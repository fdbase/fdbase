package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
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

const (
	defaultWaitTimeoutSeconds = 45
	maxWaitTimeoutSeconds     = 180
	defaultSSEHeartbeat       = 15 * time.Second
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
		case errors.Is(err, runtimeagent.ErrInvalid):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, runtimeagent.ErrAdmissionDenied):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		case errors.Is(err, runtimeagent.ErrRunnerUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes the authenticated Headless Agent Run HTTP API (`/api/v1/agent/runs/*`)
// powered directly by the core Agent Execution Kernel (`internal/runtime/agent`),
// operating cleanly even when optional `ext-conversations` is disabled.
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Gateway    *gateway.Store
	Audit      *coreops.AuditService
	Runs       *runtimeagent.RunService
	AgentRooms contracts.AgentProfileLookupBridge
	Compute    *compute.Service
	HA         *ha.ControlBus

	mu sync.RWMutex
}

// SetAgentRooms attaches or detaches the optional AgentRooms profile lookup bridge dynamically.
func (h *Handler) SetAgentRooms(s contracts.AgentProfileLookupBridge) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.AgentRooms = s
	h.mu.Unlock()
}

func (h *Handler) agentRooms() contracts.AgentProfileLookupBridge {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	s := h.AgentRooms
	h.mu.RUnlock()
	return s
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

// RegisterRaw mounts the live SSE stream endpoint for a headless agent run.
func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodGet, "/api/v1/agent/runs/{run_id}/events", h.handleRunEvents)
}

type CreateAgentRunInput struct {
	Body struct {
		SpaceID           string              `json:"space_id,omitempty"`
		SpaceSlug         string              `json:"space_slug,omitempty"`
		ConversationID    string              `json:"conversation_id,omitempty"`
		Prompt            string              `json:"prompt,omitempty"`
		Content           string              `json:"content,omitempty"`
		Message           string              `json:"message,omitempty"`
		History           []contracts.Message `json:"history,omitempty"`
		PersonaMD         string              `json:"persona_md,omitempty"`
		SystemPrompt      string              `json:"system_prompt,omitempty"`
		Mode              string              `json:"mode,omitempty" default:"execute" enum:",execute,plan,deep_plan"`
		ModelAlias        string              `json:"model_alias,omitempty"`
		Engine            string              `json:"engine,omitempty"`
		ComputeNodeID     string              `json:"compute_node_id,omitempty"`
		ComputeNodeSlug   string              `json:"compute_node_slug,omitempty"`
		ExecutionLocality string              `json:"execution_locality,omitempty" enum:",server_process,server_container,desktop_local,remote_node"`
		BillingMode       string              `json:"billing_mode,omitempty" enum:",byok_api,byos_subscription,local_free"`
		WorkDir           string              `json:"work_dir,omitempty"`
		AgentProfileID    string              `json:"agent_profile_id,omitempty"`
		ApprovalMode      string              `json:"approval_mode,omitempty" enum:",auto,confirm_write,confirm_all"`
		ParentRunID       string              `json:"parent_run_id,omitempty"`
		Temperature       *float64            `json:"temperature,omitempty"`
		ReasoningEffort   string              `json:"reasoning_effort,omitempty"`
		StreamingBehavior string              `json:"streaming_behavior,omitempty"`
		Locale            string              `json:"locale,omitempty"`
		Wait              bool                `json:"wait,omitempty"`
		TimeoutSeconds    int                 `json:"timeout_seconds,omitempty"`
	}
}

type CreateAgentRunOutput struct {
	Body runtimeagent.StartRunResult
}

type ListAgentRunsInput struct {
	SpaceID        string `query:"space_id"`
	SpaceSlug      string `query:"space_slug"`
	ConversationID string `query:"conversation_id"`
	Status         string `query:"status" enum:",queued,running,waiting_approval,completed,aborted,failed"`
	Limit          int    `query:"limit" default:"50"`
	Offset         int    `query:"offset" default:"0"`
}

type ListAgentRunsOutput struct {
	Body struct {
		Items []runtimeagent.AgentRun `json:"items"`
	}
}

type RunIDPathInput struct {
	RunID string `path:"run_id"`
}

type AgentRunOutput struct {
	Body runtimeagent.AgentRun
}

type CancelAgentRunInput struct {
	RunID string `path:"run_id"`
	Body  struct {
		Reason string `json:"reason,omitempty"`
	}
}

type CancelAgentRunOutput struct {
	Body struct {
		Canceled bool                  `json:"canceled"`
		Run      runtimeagent.AgentRun `json:"run"`
	}
}

type SyncAgentRunInput struct {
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

type SyncAgentRunOutput struct {
	Body runtimeagent.SyncExternalRunResult
}

type KillSwitchAgentRunsOutput struct {
	Body runtimeagent.KillSwitchResult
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

// RegisterHuma registers all OpenAPI 3.1 Headless Agent Run endpoints.
func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:   "create-agent-run",
		Method:        http.MethodPost,
		Path:          "/api/v1/agent/runs",
		Summary:       "Start a headless Agent Execution Kernel run (server or desktop_local)",
		Tags:          []string{"Agent Runs"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *CreateAgentRunInput) (*CreateAgentRunOutput, error) {
		if h.Runs == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent run service unavailable")
		}
		p, hasAuth, err := h.requireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}

		orgID := httpx.CurrentOrgID(ctx)
		if hasAuth && strings.TrimSpace(p.Org.ID) != "" {
			orgID = p.Org.ID
		}

		spaceID, spaceSlug, err := h.resolveSpaceForWrite(ctx, in.Body.SpaceID, in.Body.SpaceSlug)
		if err != nil {
			return nil, err
		}

		prompt := firstNonEmpty(in.Body.Prompt, in.Body.Content, in.Body.Message)
		locality := strings.TrimSpace(in.Body.ExecutionLocality)
		if prompt == "" && locality != runtimeagent.LocalityDesktopLocal {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "prompt is required")
		}
		workDir := strings.TrimSpace(in.Body.WorkDir)
		if workDir != "" && locality != runtimeagent.LocalityDesktopLocal && locality != runtimeagent.LocalityRemoteNode {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "work_dir is only permitted for desktop_local or remote_node runs")
		}

		engine := strings.TrimSpace(in.Body.Engine)
		modelAlias := strings.TrimSpace(in.Body.ModelAlias)
		billingMode := strings.TrimSpace(in.Body.BillingMode)
		computeNodeID := strings.TrimSpace(in.Body.ComputeNodeID)
		computeNodeSlug := strings.TrimSpace(in.Body.ComputeNodeSlug)
		profileID := strings.TrimSpace(in.Body.AgentProfileID)
		personaMD := firstNonEmpty(in.Body.PersonaMD, in.Body.SystemPrompt)
		var agentPolicy *contracts.AgentPolicy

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
			agentPolicy = buildAgentPolicyFromProfile(*prof)
		}
		if reqApproval := strings.TrimSpace(in.Body.ApprovalMode); reqApproval != "" {
			reqRank := approvalPolicyRank(reqApproval)
			if reqRank == 0 {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid approval_mode")
			}
			if agentPolicy == nil {
				agentPolicy = &contracts.AgentPolicy{ApprovalPolicy: reqApproval}
			} else if existingRank := approvalPolicyRank(agentPolicy.ApprovalPolicy); existingRank > 0 && reqRank < existingRank {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "approval_mode cannot loosen agent profile approval policy")
			} else {
				agentPolicy.ApprovalPolicy = reqApproval
			}
		}

		// Resolve compute_node_id (UUID) <-> compute_node_slug cleanly.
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

		meta := httpx.MetaFromContext(ctx)
		actor := contracts.Actor{
			OrgID:             orgID,
			Locale:            firstNonEmpty(in.Body.Locale, meta.Locale, meta.AcceptLanguage),
			Engine:            engine,
			ModelAlias:        modelAlias,
			ComputeNodeID:     computeNodeID,
			ComputeNodeSlug:   computeNodeSlug,
			ExecutionLocality: locality,
			BillingMode:       billingMode,
			WorkDir:           workDir,
			SpaceModelPolicy:  spacePolicy,
			StreamingMode:     strings.TrimSpace(in.Body.StreamingBehavior),
			AgentProfileID:    profileID,
			AgentPolicy:       agentPolicy,
			Temperature:       in.Body.Temperature,
			ReasoningEffort:   strings.TrimSpace(in.Body.ReasoningEffort),
		}
		if hasAuth {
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

		waitTimeout := time.Duration(defaultWaitTimeoutSeconds) * time.Second
		if in.Body.TimeoutSeconds > 0 {
			sec := in.Body.TimeoutSeconds
			if sec > maxWaitTimeoutSeconds {
				sec = maxWaitTimeoutSeconds
			}
			waitTimeout = time.Duration(sec) * time.Second
		}

		parentRunID := strings.TrimSpace(in.Body.ParentRunID)
		if parentRunID != "" {
			if _, _, pErr := h.requireRunAccess(ctx, parentRunID, auth.PermRead, false); pErr != nil {
				return nil, pErr
			}
		}

		res, err := h.Runs.StartRun(ctx, runtimeagent.StartRunInput{
			OrgID:             orgID,
			SpaceID:           spaceID,
			SpaceSlug:         spaceSlug,
			ConversationID:    strings.TrimSpace(in.Body.ConversationID),
			Prompt:            prompt,
			History:           in.Body.History,
			PersonaMD:         personaMD,
			Mode:              strings.TrimSpace(in.Body.Mode),
			Engine:            engine,
			ModelAlias:        modelAlias,
			ComputeNodeID:     computeNodeID,
			ComputeNodeSlug:   computeNodeSlug,
			ExecutionLocality: locality,
			BillingMode:       billingMode,
			WorkDir:           strings.TrimSpace(in.Body.WorkDir),
			SpaceModelPolicy:  spacePolicy,
			StreamingMode:     strings.TrimSpace(in.Body.StreamingBehavior),
			AgentProfileID:    profileID,
			AgentPolicy:       agentPolicy,
			ParentRunID:       parentRunID,
			Temperature:       in.Body.Temperature,
			ReasoningEffort:   strings.TrimSpace(in.Body.ReasoningEffort),
			Locale:            actor.Locale,
			Actor:             actor,
			Wait:              in.Body.Wait,
			WaitTimeout:       waitTimeout,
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
		Summary:     "List headless agent runs accessible to the authenticated caller",
		Tags:        []string{"Agent Runs"},
	}, func(ctx context.Context, in *ListAgentRunsInput) (*ListAgentRunsOutput, error) {
		if h.Runs == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent run service unavailable")
		}
		p, hasAuth, err := h.requireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID := httpx.CurrentOrgID(ctx)
		if hasAuth && strings.TrimSpace(p.Org.ID) != "" {
			orgID = p.Org.ID
		}

		filter := runtimeagent.ListRunsFilter{
			OrgID:          orgID,
			ConversationID: strings.TrimSpace(in.ConversationID),
			Status:         strings.TrimSpace(in.Status),
			Limit:          in.Limit,
			Offset:         in.Offset,
		}

		if strings.TrimSpace(in.SpaceID) != "" || strings.TrimSpace(in.SpaceSlug) != "" {
			spID, _, spErr := h.resolveSpaceForPerm(ctx, in.SpaceID, in.SpaceSlug, auth.PermRead)
			if spErr != nil {
				return nil, spErr
			}
			filter.SpaceID = spID
		} else if hasAuth && !httpx.IsAdminRole(p.User.Role) {
			spaces, lErr := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
			if lErr != nil {
				return nil, lErr
			}
			allowed := make([]string, 0, len(spaces))
			for _, sp := range spaces {
				allowed = append(allowed, sp.ID)
			}
			filter.AllowedSpaceIDs = allowed
			filter.TriggeredByUser = p.User.ID
		}
		if hasAuth && !httpx.IsAdminRole(p.User.Role) {
			filter.PrivateConvOwnerUserID = p.User.ID
		}

		items, err := h.Runs.ListRuns(ctx, filter)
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
		Summary:     "Get status and metadata for a headless agent run",
		Tags:        []string{"Agent Runs"},
	}, func(ctx context.Context, in *RunIDPathInput) (*AgentRunOutput, error) {
		run, _, err := h.requireRunAccess(ctx, in.RunID, auth.PermRead, false)
		if err != nil {
			return nil, err
		}
		return &AgentRunOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "cancel-agent-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs/{run_id}/cancel",
		Summary:     "Cancel/abort a headless agent run",
		Tags:        []string{"Agent Runs"},
	}, func(ctx context.Context, in *CancelAgentRunInput) (*CancelAgentRunOutput, error) {
		run, _, err := h.requireRunAccess(ctx, in.RunID, auth.PermWrite, false)
		if err != nil {
			return nil, err
		}
		updated, err := h.Runs.CancelRun(ctx, run.ID, strings.TrimSpace(in.Body.Reason))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.HA != nil && run.ConversationID != "" {
			if pubErr := h.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventRunCancel,
				OrgID:  run.OrgID,
				ConvID: run.ConversationID,
				Reason: firstNonEmpty(in.Body.Reason, "aborted"),
			}); pubErr != nil {
				slog.Warn("failed to broadcast HA run_cancel signal", "run_id", run.ID, "error", pubErr)
			}
		}
		out := &CancelAgentRunOutput{}
		out.Body.Canceled = true
		out.Body.Run = updated
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-agent-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs/{run_id}/sync",
		Summary:     "Sync checkpoint or terminal state for an externally executed run (desktop_local offline sync)",
		Tags:        []string{"Agent Runs"},
	}, func(ctx context.Context, in *SyncAgentRunInput) (*SyncAgentRunOutput, error) {
		existingRun, p, err := h.requireRunAccess(ctx, in.RunID, auth.PermWrite, true)
		if err != nil {
			return nil, err
		}
		if existingRun.ExecutionLocality != runtimeagent.LocalityDesktopLocal {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "external run sync is only permitted for desktop_local runs")
		}

		res, err := h.Runs.SyncExternalRun(ctx, runtimeagent.SyncExternalRunInput{
			RunID:             existingRun.ID,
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
			userID := strings.TrimSpace(p.User.ID)
			if userID == "" {
				userID = res.Run.TriggeredByUserID
			}
			usageRec := BuildExternalRunUsageRecord(res.Run, userID, in.Body.TokenUsage)
			if uErr := h.Gateway.RecordUsage(ctx, usageRec); uErr != nil {
				slog.Warn("failed to record byos_local usage for external agent run", "run_id", res.Run.ID, "error", uErr)
			}
		}

		return &SyncAgentRunOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "kill-switch-agent-runs",
		Method:      http.MethodPost,
		Path:        "/api/v1/agent/runs/kill-switch",
		Summary:     "Emergency org-wide Kill Switch aborting all active agent runs",
		Tags:        []string{"Agent Runs"},
	}, func(ctx context.Context, _ *struct{}) (*KillSwitchAgentRunsOutput, error) {
		if h.Runs == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent run service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.Runs.KillSwitchAll(ctx, p.Org.ID)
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
		if h.Audit != nil {
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:         p.Org.ID,
				ActorType:     "user",
				ActorID:       p.User.ID,
				Action:        "kill_switch.triggered",
				TargetType:    "organization",
				TargetID:      p.Org.ID,
				ImpactMetrics: map[string]any{"risk_blocked": 1},
				Detail: map[string]any{
					"aborted_count": res.AbortedCount,
					"elapsed_ms":    res.ElapsedMs,
				},
				IPAddr: httpx.MetaFromContext(ctx).ClientIP,
			})
		}
		return &KillSwitchAgentRunsOutput{Body: res}, nil
	})
}

func (h *Handler) handleRunEvents(w http.ResponseWriter, r *http.Request) {
	runID := strings.TrimSpace(chi.URLParam(r, "run_id"))
	run, _, err := h.requireRunAccess(r.Context(), runID, auth.PermRead, false)
	if err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	lastID := parseLastEventID(r.Header.Get("Last-Event-ID"))
	if lastID == 0 {
		lastID = parseLastEventID(r.URL.Query().Get("after_seq"))
	}

	replay, ch, unsub := h.Runs.Subscribe(run.ID, lastID)
	defer unsub()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher.Flush()

	writeEvent := func(ev runtimeagent.RunStreamEvent) bool {
		if _, wErr := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, string(ev.Data)); wErr != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	for _, ev := range replay {
		if !writeEvent(ev) {
			return
		}
		if isTerminalStreamEvent(ev.Type) {
			return
		}
	}

	// If the run is already terminal and no replay events ended it, emit synthetic status snapshot and close.
	if runtimeagent.IsTerminalRunStatus(run.Status) {
		evType := runtimeagent.EventRunCompleted
		if run.Status == runtimeagent.RunStatusFailed {
			evType = runtimeagent.EventRunFailed
		} else if run.Status == runtimeagent.RunStatusAborted {
			evType = runtimeagent.EventRunAborted
		}
		_ = writeEvent(runtimeagent.RunStreamEvent{
			Seq:       lastID + 1,
			RunID:     run.ID,
			Type:      evType,
			Timestamp: time.Now().UTC(),
			Data:      contracts.FormatJSON(map[string]any{"run_id": run.ID, "status": run.Status, "error": run.Error}),
		})
		return
	}

	heartbeat := time.NewTicker(defaultSSEHeartbeat)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if _, wErr := fmt.Fprint(w, ": ping\n\n"); wErr != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			if !writeEvent(ev) {
				return
			}
			if isTerminalStreamEvent(ev.Type) {
				return
			}
		}
	}
}

func (h *Handler) requireAuthenticated(ctx context.Context) (auth.Principal, bool, error) {
	if h.Auth == nil {
		p, ok := auth.PrincipalFromContext(ctx)
		return p, ok, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, false, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	return p, true, nil
}

func (h *Handler) resolveSpaceForWrite(ctx context.Context, rawID, rawSlug string) (string, string, error) {
	if strings.TrimSpace(rawID) == "" && strings.TrimSpace(rawSlug) == "" {
		return "", "", nil
	}
	return h.resolveSpaceForPerm(ctx, rawID, rawSlug, auth.PermWrite)
}

func (h *Handler) resolveSpaceForPerm(ctx context.Context, rawID, rawSlug, perm string) (string, string, error) {
	spaceID := strings.TrimSpace(rawID)
	spaceSlug := strings.TrimSpace(rawSlug)
	if spaceID == "" && spaceSlug != "" {
		if h.Store == nil {
			return "", "", httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "storage unavailable")
		}
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, spaceSlug, perm)
		if err != nil {
			return "", "", err
		}
		return sp.ID, sp.Slug, nil
	}
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return "", "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid space_id")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, perm); err != nil {
			return "", "", err
		}
		if spaceSlug == "" && h.Store != nil {
			if spaces, err := h.Store.ListSpaces(ctx); err == nil {
				for _, sp := range spaces {
					if sp.ID == spaceID {
						spaceSlug = sp.Slug
						break
					}
				}
			}
		}
	}
	return spaceID, spaceSlug, nil
}

func (h *Handler) requireRunAccess(ctx context.Context, rawRunID, perm string, initiatorOrAdminOnly bool) (runtimeagent.AgentRun, auth.Principal, error) {
	if h.Runs == nil {
		return runtimeagent.AgentRun{}, auth.Principal{}, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "agent run service unavailable")
	}
	p, hasAuth, err := h.requireAuthenticated(ctx)
	if err != nil {
		return runtimeagent.AgentRun{}, auth.Principal{}, err
	}
	run, err := h.Runs.GetRun(ctx, strings.TrimSpace(rawRunID))
	if err != nil {
		return runtimeagent.AgentRun{}, auth.Principal{}, httpx.MapErr(err)
	}
	if hasAuth {
		if p.Org.ID != "" && run.OrgID != p.Org.ID {
			return runtimeagent.AgentRun{}, auth.Principal{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "run not found")
		}
		isAdmin := httpx.IsAdminRole(p.User.Role)
		if run.SpaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, run.SpaceID, perm); err != nil {
				return runtimeagent.AgentRun{}, auth.Principal{}, err
			}
		} else if !isAdmin && (run.TriggeredByUserID == "" || run.TriggeredByUserID != p.User.ID) {
			return runtimeagent.AgentRun{}, auth.Principal{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient permission to access this run")
		}
		if run.ConversationID != "" && !isAdmin && (run.TriggeredByUserID == "" || run.TriggeredByUserID != p.User.ID) {
			return runtimeagent.AgentRun{}, auth.Principal{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "conversation-bound run access requires run initiator or org admin")
		}
		if initiatorOrAdminOnly && !isAdmin && (run.TriggeredByUserID == "" || run.TriggeredByUserID != p.User.ID) {
			return runtimeagent.AgentRun{}, auth.Principal{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only the run initiator or org admin may sync this run")
		}
	}
	return run, p, nil
}

// BuildExternalRunUsageRecord constructs a zero-cash-cost `byos_local` gateway.UsageRecord
// from a synced desktop_local AgentRun and its reported token_usage JSON.
func BuildExternalRunUsageRecord(run runtimeagent.AgentRun, userID string, tokenUsageRaw json.RawMessage) gateway.UsageRecord {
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
	model := firstNonEmpty(parsed.Model, run.ModelAlias, run.Engine)
	zeroCost := int64(0)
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
		CachedTokens:       parsed.CachedTokens,
		ReasoningTokens:    parsed.ReasoningTokens,
		CacheWrite5mTokens: parsed.CacheWrite5mTokens,
		CacheWrite1hTokens: parsed.CacheWrite1hTokens,
		EstimatedCostCents: &zeroCost,
		CostMicros:         &zeroCost,
		LatencyMS:          parsed.LatencyMS,
	}
}

func buildAgentPolicyFromProfile(prof contracts.AgentProfileBridgeSnapshot) *contracts.AgentPolicy {
	policy := &contracts.AgentPolicy{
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

func approvalPolicyRank(mode string) int {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "auto":
		return 1
	case "confirm_write":
		return 2
	case "confirm_all", "strict":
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

func parseLastEventID(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func isTerminalStreamEvent(evType string) bool {
	return evType == runtimeagent.EventRunCompleted ||
		evType == runtimeagent.EventRunFailed ||
		evType == runtimeagent.EventRunAborted ||
		evType == runtimeagent.EventKillSwitch
}
