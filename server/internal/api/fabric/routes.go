package fabric

import (
	"context"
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

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterErrorMapper(func(err error) int {
		switch {
		case errors.Is(err, compute.ErrInvalidNodeToken):
			return http.StatusUnauthorized
		case errors.Is(err, compute.ErrPermissionDenied):
			return http.StatusForbidden
		case errors.Is(err, compute.ErrQuotaExceeded):
			return http.StatusTooManyRequests
		case errors.Is(err, compute.ErrNotFound):
			return http.StatusNotFound
		case errors.Is(err, compute.ErrConflict):
			return http.StatusConflict
		case errors.Is(err, compute.ErrInvalidInput):
			return http.StatusBadRequest
		case errors.Is(err, compute.ErrDatabaseRequired):
			return http.StatusServiceUnavailable
		default:
			return 0
		}
	})
}

// Handler exposes Unified Intelligence Fabric (Runtimes, Compute Nodes, Reverse WS & HA Node Bridge) endpoints.
type Handler struct {
	Port            string
	Auth            *auth.Service
	Store           storage.Store
	Gateway         *gateway.Store
	Audit           *coreops.AuditService
	Compute         *compute.Service
	RunnerRegistry  drivers.RuntimeLister
	ComputeNodeHub  *bridge.ComputeNodeWSHub
	LocalModelProbe func(ctx context.Context) []drivers.RemoteLocalModel
	HA              *ha.ControlBus
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	r.Get("/api/v1/compute-nodes/{slug}/ws", h.handleComputeNodeWS)
	if h.HA != nil && h.ComputeNodeHub != nil {
		r.Post(ha.InternalNodeDispatchPath, h.handleInternalNodeDispatch)
		r.Post(ha.InternalNodeCancelPath, h.handleInternalNodeCancel)
		r.Post(ha.InternalNodeLocalLLMPath, h.handleInternalNodeLocalLLM)
	}
}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type ListRuntimesInput struct {
	SpaceID   string `query:"space_id"`
	SpaceSlug string `query:"space_slug"`
}

type ListRuntimesOutput struct {
	Body struct {
		SpaceID     string                     `json:"space_id,omitempty"`
		ModelPolicy string                     `json:"model_policy"`
		Items       []drivers.RuntimeInfo      `json:"items"`
		LocalModels []drivers.RemoteLocalModel `json:"local_models"`
	}
}

type EnrollComputeNodeBodyInput struct {
	Body struct {
		Slug          string         `json:"slug" minLength:"1"`
		Name          string         `json:"name,omitempty"`
		Scope         string         `json:"scope,omitempty" enum:",personal,org"`
		OwnerUserID   string         `json:"owner_user_id,omitempty"`
		Kind          string         `json:"kind,omitempty"`
		RuntimeDriver string         `json:"runtime_driver,omitempty"`
		Transport     string         `json:"transport,omitempty"`
		MaxSlots      int            `json:"max_slots,omitempty"`
		Labels        map[string]any `json:"labels,omitempty"`
		Capabilities  map[string]any `json:"capabilities,omitempty"`
	}
}

type EnrollComputeNodeOutput struct {
	Body compute.EnrollComputeNodeResult
}

type ListComputeNodesOutput struct {
	Body struct {
		Items []compute.ComputeNode `json:"items"`
	}
}

type HeartbeatComputeNodeBodyInput struct {
	Body struct {
		Slug            string                         `json:"slug" minLength:"1"`
		Name            string                         `json:"name,omitempty"`
		Kind            string                         `json:"kind,omitempty"`
		RuntimeDriver   string                         `json:"runtime_driver,omitempty"`
		Transport       string                         `json:"transport,omitempty"`
		Labels          map[string]any                 `json:"labels,omitempty"`
		Capabilities    map[string]any                 `json:"capabilities,omitempty"`
		InstalledAgents []compute.InstalledAgentInfo   `json:"installed_agents,omitempty"`
		LocalModels     []compute.LocalModelServerInfo `json:"local_models,omitempty"`
		MaxSlots        int                            `json:"max_slots,omitempty"`
		ActiveSlots     int                            `json:"active_slots,omitempty"`
		EndpointURL     string                         `json:"endpoint_url,omitempty"`
		Status          string                         `json:"status,omitempty"`
		LeaseTTLSec     int                            `json:"lease_ttl_sec,omitempty"`
	}
}

type ComputeNodeOutput struct {
	Body compute.ComputeNode
}

func (h *Handler) isSystemUninitialized(ctx context.Context) bool {
	if h.Auth == nil {
		return false
	}
	st, err := h.Auth.SetupStatus(ctx)
	if err != nil {
		return false
	}
	return !st.Initialized
}

func (h *Handler) resolveSpaceModelPolicy(ctx context.Context, spaceID string) string {
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return drivers.SpaceModelPolicyAny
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
	return drivers.SpaceModelPolicyAny
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-runtimes",
		Method:      http.MethodGet,
		Path:        "/api/v1/runtimes",
		Summary:     "List available execution engines (server Pi/ACP + online compute nodes) and host local inference servers",
		Tags:        []string{"Fabric"},
	}, func(ctx context.Context, in *ListRuntimesInput) (*ListRuntimesOutput, error) {
		p, authenticated := auth.PrincipalFromContext(ctx)
		if h.Auth == nil {
			authenticated = true
		}
		if !authenticated && !h.isSystemUninitialized(ctx) {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}

		spaceID := ""
		modelPolicy := drivers.SpaceModelPolicyAny

		if authenticated {
			var err error
			spaceID, err = httpx.ResolveSpaceID(ctx, h.Store, in.SpaceID, in.SpaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if spaceID != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermRead); err != nil {
					return nil, err
				}
				modelPolicy = h.resolveSpaceModelPolicy(ctx, spaceID)
			}
		}

		var runtimes []drivers.RuntimeInfo
		if h.RunnerRegistry != nil {
			runtimes = h.RunnerRegistry.ListRuntimes(ctx, modelPolicy)
		} else if authenticated && h.ComputeNodeHub != nil {
			for _, node := range h.ComputeNodeHub.ListOnlineNodes() {
				for _, ag := range node.InstalledAgents {
					if !ag.Available {
						continue
					}
					engine := "remote:" + node.Slug + ":" + ag.ID
					runtimes = append(runtimes, drivers.RuntimeInfo{
						Engine:         engine,
						DisplayName:    ag.DisplayName,
						Protocol:       ag.Protocol,
						BillingMode:    drivers.BillingModeLocalFree,
						Locality:       drivers.LocalityRemoteNode,
						NodeSlug:       node.Slug,
						NodeName:       node.Name,
						Available:      ag.Available,
						AuthReady:      ag.AuthReady,
						Version:        ag.Version,
						Binary:         ag.Binary,
						AllowedInSpace: true,
						LocalModels:    node.LocalModels,
					})
				}
			}
		}

		if !authenticated {
			// Uninitialized setup mode: return only safe host-local read-only probes & built-in pi,
			// never exposing remote compute nodes or organization metadata.
			safe := make([]drivers.RuntimeInfo, 0, len(runtimes))
			for _, rt := range runtimes {
				if rt.Locality == drivers.LocalityRemoteNode || rt.NodeSlug != "" {
					continue
				}
				safe = append(safe, rt)
			}
			runtimes = safe
		} else if h.Auth != nil {
			if h.Compute == nil {
				// Fail closed: without compute node ACL storage, never expose remote nodes.
				safe := make([]drivers.RuntimeInfo, 0, len(runtimes))
				for _, rt := range runtimes {
					if rt.Locality == drivers.LocalityRemoteNode || rt.NodeSlug != "" {
						continue
					}
					safe = append(safe, rt)
				}
				runtimes = safe
			} else {
				// Enforce per-org / personal node visibility for remote compute nodes without 50-node truncation.
				isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
				filter := compute.ListNodesFilter{
					OrgID:   p.Org.ID,
					NoLimit: true,
				}
				if !isAdmin {
					filter.OwnerUserID = p.User.ID
					filter.IncludeOrgWide = true
				}
				visibleNodes, err := h.Compute.ListNodes(ctx, filter)
				if err != nil {
					return nil, httpx.MapErr(err)
				}
				allowedSlugs := make(map[string]struct{}, len(visibleNodes))
				for _, n := range visibleNodes {
					allowedSlugs[strings.ToLower(strings.TrimSpace(n.Slug))] = struct{}{}
				}
				filtered := make([]drivers.RuntimeInfo, 0, len(runtimes))
				for _, rt := range runtimes {
					if rt.Locality == drivers.LocalityRemoteNode || rt.NodeSlug != "" {
						if _, ok := allowedSlugs[strings.ToLower(strings.TrimSpace(rt.NodeSlug))]; !ok {
							continue
						}
					}
					filtered = append(filtered, rt)
				}
				runtimes = filtered
			}
		}

		if runtimes == nil {
			runtimes = []drivers.RuntimeInfo{}
		}

		var localModels []drivers.RemoteLocalModel
		if h.LocalModelProbe != nil {
			localModels = h.LocalModelProbe(ctx)
		} else {
			localModels = probeHostLocalModels(ctx, netsec.ParseListenPort(h.Port))
		}
		if localModels == nil {
			localModels = []drivers.RemoteLocalModel{}
		}

		out := &ListRuntimesOutput{}
		out.Body.SpaceID = spaceID
		out.Body.ModelPolicy = modelPolicy
		out.Body.Items = runtimes
		out.Body.LocalModels = localModels
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-compute-nodes",
		Method:      http.MethodGet,
		Path:        "/api/v1/compute-nodes",
		Summary:     "List heterogeneous compute nodes with heartbeat lease status",
		Tags:        []string{"Fabric"},
	}, func(ctx context.Context, _ *struct{}) (*ListComputeNodesOutput, error) {
		out := &ListComputeNodesOutput{}
		out.Body.Items = []compute.ComputeNode{}
		if h.Compute == nil {
			return out, nil
		}
		filter := compute.ListNodesFilter{OrgID: httpx.CurrentOrgID(ctx)}
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok && p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				filter.OwnerUserID = p.User.ID
				filter.IncludeOrgWide = true
			}
		}
		items, err := h.Compute.ListNodes(ctx, filter)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "heartbeat-compute-node",
		Method:      http.MethodPost,
		Path:        "/api/v1/compute-nodes/heartbeat",
		Summary:     "Register or renew a heterogeneous compute node heartbeat lease (accepts Admin/Owner or Bearer node_token)",
		Tags:        []string{"Fabric"},
	}, func(ctx context.Context, in *HeartbeatComputeNodeBodyInput) (*ComputeNodeOutput, error) {
		if h.Compute == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "compute node service unavailable")
		}

		meta := httpx.MetaFromContext(ctx)
		lease := time.Duration(in.Body.LeaseTTLSec) * time.Second
		hbIn := compute.HeartbeatNodeInput{
			Slug:            in.Body.Slug,
			Name:            strings.TrimSpace(in.Body.Name),
			Kind:            strings.TrimSpace(in.Body.Kind),
			RuntimeDriver:   strings.TrimSpace(in.Body.RuntimeDriver),
			Transport:       in.Body.Transport,
			Labels:          in.Body.Labels,
			Capabilities:    in.Body.Capabilities,
			InstalledAgents: in.Body.InstalledAgents,
			LocalModels:     in.Body.LocalModels,
			MaxSlots:        in.Body.MaxSlots,
			ActiveSlots:     in.Body.ActiveSlots,
			EndpointURL:     in.Body.EndpointURL,
			Status:          in.Body.Status,
			LeaseTTL:        lease,
		}
		if strings.HasPrefix(meta.BearerToken, compute.NodeTokenPrefix) {
			node, err := h.Compute.HeartbeatNodeByToken(ctx, meta.BearerToken, hbIn)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			return &ComputeNodeOutput{Body: *node}, nil
		}

		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		hbIn.OrgID = p.Org.ID
		node, err := h.Compute.HeartbeatNode(ctx, hbIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ComputeNodeOutput{Body: *node}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "enroll-compute-node",
		Method:        http.MethodPost,
		Path:          "/api/v1/compute-nodes/enroll",
		Summary:       "Enroll a personal or organization-shared compute node and issue a one-time node_token",
		Tags:          []string{"Fabric"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *EnrollComputeNodeBodyInput) (*EnrollComputeNodeOutput, error) {
		if h.Compute == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "compute node service unavailable")
		}

		orgID := httpx.CurrentOrgID(ctx)
		actorUserID := httpx.CurrentUserID(ctx)
		actorRole := auth.RoleOwner
		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			orgID = p.Org.ID
			actorUserID = p.User.ID
			actorRole = p.User.Role
		}

		res, err := h.Compute.EnrollComputeNode(ctx, compute.EnrollComputeNodeInput{
			OrgID:         orgID,
			ActorUserID:   actorUserID,
			ActorRole:     actorRole,
			Scope:         in.Body.Scope,
			OwnerUserID:   in.Body.OwnerUserID,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Kind:          in.Body.Kind,
			RuntimeDriver: in.Body.RuntimeDriver,
			Transport:     in.Body.Transport,
			MaxSlots:      in.Body.MaxSlots,
			Labels:        in.Body.Labels,
			Capabilities:  in.Body.Capabilities,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.TokenRotated && res.Node != nil {
			if h.ComputeNodeHub != nil {
				h.ComputeNodeHub.DisconnectNode(res.Node.Slug, int(bridge.StatusCodeAuthRevoked), "node_token_rotated")
			}
			if h.HA != nil {
				_ = h.HA.Publish(ctx, ha.ControlSignal{
					Type:     ha.EventNodeRevoked,
					OrgID:    orgID,
					NodeSlug: res.Node.Slug,
					Reason:   "node_token_rotated",
				})
			}
		}
		if res.Node != nil {
			action := "compute_node.enrolled"
			if res.TokenRotated {
				action = "compute_node.token_rotated"
			}
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      orgID,
				ActorType:  "user",
				ActorID:    actorUserID,
				Action:     action,
				TargetType: "compute_node",
				TargetID:   res.Node.ID,
				Detail: map[string]any{
					"slug":          res.Node.Slug,
					"name":          res.Node.Name,
					"scope":         strings.TrimSpace(in.Body.Scope),
					"kind":          res.Node.Kind,
					"transport":     res.Node.Transport,
					"owner_user_id": res.Node.OwnerUserID,
					"token_rotated": res.TokenRotated,
				},
				IPAddr: httpx.MetaFromContext(ctx).ClientIP,
			})
		}
		return &EnrollComputeNodeOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-compute-node",
		Method:      http.MethodDelete,
		Path:        "/api/v1/compute-nodes/{slug}",
		Summary:     "Revoke and delete a compute node (owner of personal node or org admin/owner) and disconnect its Reverse WS tunnel with 4401",
		Tags:        []string{"Fabric"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*httpx.DeletedOutput, error) {
		if h.Compute == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "compute node service unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		actorUserID := httpx.CurrentUserID(ctx)
		actorRole := auth.RoleOwner
		if h.Auth != nil {
			p, err := httpx.RequireSessionCookie(ctx, h.Auth)
			if err != nil {
				return nil, err
			}
			orgID = p.Org.ID
			actorUserID = p.User.ID
			actorRole = p.User.Role
		}
		slug := strings.ToLower(strings.TrimSpace(in.Slug))
		if err := h.Compute.DeleteNode(ctx, orgID, actorUserID, actorRole, slug); err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.ComputeNodeHub != nil {
			h.ComputeNodeHub.DisconnectNode(slug, int(bridge.StatusCodeAuthRevoked), "node_revoked")
		}
		if h.HA != nil {
			_ = h.HA.Publish(ctx, ha.ControlSignal{
				Type:     ha.EventNodeRevoked,
				OrgID:    orgID,
				NodeSlug: slug,
				Reason:   "node_revoked",
			})
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      orgID,
			ActorType:  "user",
			ActorID:    actorUserID,
			Action:     "compute_node.revoked",
			TargetType: "compute_node",
			TargetID:   slug,
			Detail: map[string]any{
				"slug":   slug,
				"reason": "node_revoked",
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = slug
		return out, nil
	})
}

// handleComputeNodeWS handles `GET /api/v1/compute-nodes/{slug}/ws`, authenticating the
// inbound node via `Authorization: Bearer <node_token>` against compute.VerifyNodeToken
// before handing off the WebSocket connection to bridge.ComputeNodeWSHub.AcceptNodeWithOwner.
func (h *Handler) handleComputeNodeWS(w http.ResponseWriter, r *http.Request) {
	if h.ComputeNodeHub == nil {
		http.Error(w, "compute node hub unavailable", http.StatusServiceUnavailable)
		return
	}
	if h.Compute == nil {
		http.Error(w, "compute node service unavailable", http.StatusServiceUnavailable)
		return
	}
	slug := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "slug")))
	authVerifier := func(ctx context.Context, targetSlug string, req *http.Request) (string, error) {
		rawToken := httpx.ExtractBearerToken(req)
		if rawToken == "" {
			return "", bridge.ErrComputeNodeAuthFailed
		}
		node, err := h.Compute.VerifyNodeToken(ctx, targetSlug, rawToken)
		if err != nil {
			return "", fmt.Errorf("%w: %v", bridge.ErrComputeNodeAuthFailed, err)
		}
		return node.OwnerUserID, nil
	}
	_ = h.ComputeNodeHub.AcceptNodeWithOwner(w, r, slug, authVerifier)
}

func (h *Handler) verifyInternalClusterPeer(w http.ResponseWriter, r *http.Request) bool {
	if h.HA == nil || h.ComputeNodeHub == nil {
		http.Error(w, "cluster compute-node bridge unavailable", http.StatusServiceUnavailable)
		return false
	}
	secret := strings.TrimSpace(h.HA.ClusterSecret())
	if secret == "" {
		http.Error(w, "cluster HMAC secret not configured", http.StatusServiceUnavailable)
		return false
	}
	if _, ok := ha.VerifyRequest(r, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); !ok {
		http.Error(w, "invalid cluster HMAC signature", http.StatusUnauthorized)
		return false
	}
	return true
}

func (h *Handler) handleInternalNodeDispatch(w http.ResponseWriter, r *http.Request) {
	if !h.verifyInternalClusterPeer(w, r) {
		return
	}
	var req drivers.RemoteDispatchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, ha.MaxSignedBodyBytes)).Decode(&req); err != nil || strings.TrimSpace(req.NodeSlug) == "" {
		http.Error(w, "invalid dispatch request", http.StatusBadRequest)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	var mu sync.Mutex
	writeFrame := func(frame map[string]any) {
		b, err := json.Marshal(frame)
		if err != nil {
			return
		}
		mu.Lock()
		_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		flusher.Flush()
		mu.Unlock()
	}

	res, err := h.ComputeNodeHub.DispatchRun(
		r.Context(),
		req,
		func(ev drivers.RunEvent) {
			writeFrame(map[string]any{"type": "event", "event": ev})
		},
		drivers.HITLApprovalFromContext(r.Context()),
	)
	if err != nil {
		writeFrame(map[string]any{"type": "error", "error": err.Error()})
		return
	}
	writeFrame(map[string]any{"type": "result", "result": res})
}

func (h *Handler) handleInternalNodeCancel(w http.ResponseWriter, r *http.Request) {
	if !h.verifyInternalClusterPeer(w, r) {
		return
	}
	var req struct {
		NodeSlug string `json:"node_slug"`
		RunID    string `json:"run_id"`
		Reason   string `json:"reason"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil || strings.TrimSpace(req.NodeSlug) == "" {
		http.Error(w, "invalid node cancel request", http.StatusBadRequest)
		return
	}
	if err := h.ComputeNodeHub.CancelRun(r.Context(), req.NodeSlug, req.RunID, req.Reason); err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{"cancelled": true, "node_slug": req.NodeSlug, "run_id": req.RunID})
}

func (h *Handler) handleInternalNodeLocalLLM(w http.ResponseWriter, r *http.Request) {
	if !h.verifyInternalClusterPeer(w, r) {
		return
	}
	var body struct {
		NodeSlug string                      `json:"node_slug"`
		Request  bridge.LocalLLMProxyRequest `json:"request"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.NodeSlug) == "" {
		http.Error(w, "invalid local_llm proxy request", http.StatusBadRequest)
		return
	}
	resp, err := h.ComputeNodeHub.ProxyLocalLLM(r.Context(), body.NodeSlug, body.Request)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

type localModelProbeTarget struct {
	engine   string
	port     int
	baseURL  string
	probeURL string
	protocol string
	isOllama bool
}

var defaultHostLocalModelTargets = []localModelProbeTarget{
	{
		engine:   "ollama",
		port:     11434,
		baseURL:  "http://127.0.0.1:11434/v1",
		probeURL: "http://127.0.0.1:11434/api/tags",
		protocol: gateway.ProtocolOpenAI,
		isOllama: true,
	},
	{
		engine:   "lmstudio",
		port:     1234,
		baseURL:  "http://127.0.0.1:1234/v1",
		probeURL: "http://127.0.0.1:1234/v1/models",
		protocol: gateway.ProtocolOpenAI,
	},
	{
		engine:   "vllm",
		port:     8000,
		baseURL:  "http://127.0.0.1:8000/v1",
		probeURL: "http://127.0.0.1:8000/v1/models",
		protocol: gateway.ProtocolOpenAI,
	},
	{
		engine:   "mlx",
		port:     8080,
		baseURL:  "http://127.0.0.1:8080/v1",
		probeURL: "http://127.0.0.1:8080/v1/models",
		protocol: gateway.ProtocolOpenAI,
	},
}

const hostLocalModelProbeTimeout = 400 * time.Millisecond

// probeHostLocalModels concurrently probes canonical loopback local model servers
// (Ollama, LM Studio, vLLM, MLX) with a tight timeout while skipping fdbased's own
// listen port to avoid self-loop probes.
func probeHostLocalModels(ctx context.Context, selfListenPort int) []drivers.RemoteLocalModel {
	if ctx == nil {
		ctx = context.Background()
	}
	results := make([]drivers.RemoteLocalModel, len(defaultHostLocalModelTargets))
	client := &http.Client{
		Timeout: hostLocalModelProbeTimeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	var wg sync.WaitGroup
	for i, target := range defaultHostLocalModelTargets {
		results[i] = drivers.RemoteLocalModel{
			Engine:   target.engine,
			BaseURL:  target.baseURL,
			ProbeURL: target.probeURL,
			Protocol: target.protocol,
			Status:   "offline",
			Models:   []string{},
		}
		if selfListenPort > 0 && target.port == selfListenPort {
			continue
		}
		wg.Add(1)
		go func(idx int, t localModelProbeTarget) {
			defer wg.Done()
			pCtx, cancel := context.WithTimeout(ctx, hostLocalModelProbeTimeout)
			defer cancel()

			req, err := http.NewRequestWithContext(pCtx, http.MethodGet, t.probeURL, nil)
			if err != nil {
				return
			}
			req.Header.Set("Accept", "application/json")

			start := time.Now()
			resp, err := client.Do(req)
			if err != nil {
				return
			}
			defer resp.Body.Close()

			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				return
			}
			body, err := netsec.ReadBodyCapped(resp.Body, 512*1024)
			if err != nil {
				return
			}
			models := parseLocalProbeModels(body, t.isOllama)
			if models == nil {
				models = []string{}
			}
			results[idx].Status = "online"
			results[idx].LatencyMs = time.Since(start).Milliseconds()
			results[idx].Models = models
		}(i, target)
	}
	wg.Wait()
	return results
}

func parseLocalProbeModels(body []byte, isOllama bool) []string {
	var out []string
	seen := make(map[string]struct{})
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, exists := seen[id]; exists {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}

	if isOllama {
		var payload struct {
			Models []struct {
				Name  string `json:"name"`
				Model string `json:"model"`
			} `json:"models"`
		}
		if json.Unmarshal(body, &payload) == nil {
			for _, m := range payload.Models {
				if m.Name != "" {
					add(m.Name)
				} else {
					add(m.Model)
				}
			}
			return out
		}
	}

	var openAIResp struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &openAIResp) == nil && len(openAIResp.Data) > 0 {
		for _, m := range openAIResp.Data {
			add(m.ID)
		}
		return out
	}

	var modelsResp struct {
		Models []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"models"`
	}
	if json.Unmarshal(body, &modelsResp) == nil {
		for _, m := range modelsResp.Models {
			if m.ID != "" {
				add(m.ID)
			} else {
				add(m.Name)
			}
		}
	}
	return out
}
