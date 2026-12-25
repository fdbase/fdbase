package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// ListBuiltinModulesOutput is the JSON response for GET /api/v1/extensions/builtin.
type ListBuiltinModulesOutput struct {
	Body struct {
		Items          []extruntime.BuiltinModuleState `json:"items"`
		ActivePresetID string                          `json:"active_preset_id,omitempty"`
	}
}

// BuiltinModuleSlugInput binds the `{slug}` path parameter for enable/disable endpoints.
type BuiltinModuleSlugInput struct {
	Slug string `path:"slug" doc:"Built-in module slug or alias (e.g. workflows, meetings, calendar, git-kb)"`
}

// ToggleBuiltinModuleOutput is the JSON response for POST /api/v1/extensions/builtin/{slug}/{enable,disable}.
type ToggleBuiltinModuleOutput struct {
	Body struct {
		Module            extruntime.BuiltinModuleState `json:"module"`
		UIManifestVersion uint64                        `json:"ui_manifest_version"`
	}
}

// BuiltinToggleHandler exposes the runtime hot-toggle control-plane API for built-in L3 modules
// and the SSE stream for live `ui_manifest_changed` broadcasts.
type BuiltinToggleHandler struct {
	Auth       *coreauth.Service
	Audit      *coreops.AuditService
	Controller extruntime.BuiltinModuleToggleController
	Container  *extruntime.Container
	Heartbeat  time.Duration
}

var _ httpx.RouteRegistrar = (*BuiltinToggleHandler)(nil)

// RegisterRaw mounts the timeout-free SSE stream for live ui_manifest_changed notifications.
func (h *BuiltinToggleHandler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	if mountStreaming != nil {
		mountStreaming(http.MethodGet, "/api/v1/extensions/events", h.handleExtensionEventsSSE)
		return
	}
	r.Get("/api/v1/extensions/events", h.handleExtensionEventsSSE)
}

// RegisterHuma registers built-in module listing and hot enable/disable control-plane routes.
func (h *BuiltinToggleHandler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-builtin-modules",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/builtin",
		Summary:     "List all built-in core-locked and runtime-toggleable L3 modules with live activation state",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ListBuiltinModulesOutput, error) {
		ctrl, err := h.requireController()
		if err != nil {
			return nil, err
		}
		items, err := ctrl.ListBuiltinModules(ctx)
		if err != nil {
			return nil, mapBuiltinToggleErr(err)
		}
		if items == nil {
			items = []extruntime.BuiltinModuleState{}
		}
		out := &ListBuiltinModulesOutput{}
		out.Body.Items = items
		if full, ok := ctrl.(*extruntime.BuiltinModuleController); ok && full != nil {
			if presetID, pErr := full.ActivePreset(ctx); pErr == nil {
				out.Body.ActivePresetID = presetID
			}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "enable-builtin-module",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/builtin/{slug}/enable",
		Summary:     "Enable a built-in L3 module at runtime (Owner/Admin only, idempotent migration, zero restart)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *BuiltinModuleSlugInput) (*ToggleBuiltinModuleOutput, error) {
		return h.handleToggle(ctx, in.Slug, true)
	})

	huma.Register(api, huma.Operation{
		OperationID: "disable-builtin-module",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/builtin/{slug}/disable",
		Summary:     "Disable a toggleable built-in L3 module at runtime (Owner/Admin only, never drops tables)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *BuiltinModuleSlugInput) (*ToggleBuiltinModuleOutput, error) {
		return h.handleToggle(ctx, in.Slug, false)
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "stream-extension-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/events",
		Summary:     "Server-Sent Events stream broadcasting ui_manifest_changed notifications",
		Tags:        []string{"Extensions"},
		Responses: map[string]*huma.Response{
			"200": {Description: "text/event-stream emitting ui_manifest_changed frames"},
			"401": {Description: "Authentication required"},
		},
	})
}

func (h *BuiltinToggleHandler) handleToggle(ctx context.Context, slug string, enabled bool) (*ToggleBuiltinModuleOutput, error) {
	if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
		return nil, err
	}
	ctrl, err := h.requireController()
	if err != nil {
		return nil, err
	}
	actor := httpx.CurrentActor(ctx)
	state, err := ctrl.SetBuiltinModuleEnabled(ctx, slug, enabled, actor.ID)
	if err != nil {
		return nil, mapBuiltinToggleErr(err)
	}

	action := "extension.builtin.disabled"
	if enabled {
		action = "extension.builtin.enabled"
	}
	h.recordBuiltinToggleAudit(ctx, action, state)

	out := &ToggleBuiltinModuleOutput{}
	out.Body.Module = state
	if h.Container != nil {
		out.Body.UIManifestVersion = h.Container.UIManifestVersion()
	}
	return out, nil
}

func (h *BuiltinToggleHandler) requireController() (extruntime.BuiltinModuleToggleController, error) {
	if h == nil || h.Controller == nil {
		return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "BUILTIN_MODULE_CONTROLLER_UNAVAILABLE", "built-in module controller is not configured")
	}
	return h.Controller, nil
}

func (h *BuiltinToggleHandler) recordBuiltinToggleAudit(ctx context.Context, action string, state extruntime.BuiltinModuleState) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: "builtin_module",
		TargetID:   strings.TrimSpace(state.Slug),
		Detail: map[string]any{
			"slug":        state.Slug,
			"enabled":     state.Enabled,
			"category":    state.Category,
			"source":      state.Source,
			"core_locked": state.CoreLocked,
		},
		IPAddr: httpx.MetaFromContext(ctx).ClientIP,
	})
}

func (h *BuiltinToggleHandler) handleExtensionEventsSSE(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.Container == nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "EXTENSIONS_EVENTS_UNAVAILABLE", "extension events stream unavailable")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "STREAMING_UNSUPPORTED", "streaming unsupported")
		return
	}

	ch, cancel := h.Container.SubscribeUIManifestChanges()
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()

	hb := h.Heartbeat
	if hb <= 0 {
		hb = 20 * time.Second
	}
	ticker := time.NewTicker(hb)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			raw, _ := json.Marshal(ev)
			if _, err := fmt.Fprintf(w, "event: ui_manifest_changed\ndata: %s\n\n", raw); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func mapBuiltinToggleErr(err error) error {
	switch {
	case errors.Is(err, extruntime.ErrBuiltinModuleNotFound),
		errors.Is(err, extruntime.ErrPluginNotFound):
		return httpx.NewCodedError(http.StatusNotFound, "MODULE_NOT_FOUND", err.Error())
	case errors.Is(err, extruntime.ErrBuiltinModuleCoreLocked):
		return httpx.NewCodedError(http.StatusConflict, "MODULE_CORE_LOCKED", err.Error())
	case errors.Is(err, extruntime.ErrMissingPGCapability):
		return httpx.NewCodedError(http.StatusConflict, "MISSING_PG_CAPABILITY", err.Error())
	case errors.Is(err, extruntime.ErrMissingDependency):
		return httpx.NewCodedError(http.StatusConflict, "MISSING_DEPENDENCY", err.Error())
	default:
		return httpx.MapErr(err)
	}
}
