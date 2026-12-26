package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// BuiltinSnapshotSchemaVersionV1 is the canonical schema version for exported/imported
// runtime built-in module state snapshots (ADR-0014 P2-3).
const BuiltinSnapshotSchemaVersionV1 = "fdbase.builtin-snapshot/v1"

// BuiltinModuleSnapshotEntry captures the portable activation state of a single built-in module.
type BuiltinModuleSnapshotEntry struct {
	Slug       string `json:"slug"`
	Enabled    bool   `json:"enabled"`
	CoreLocked bool   `json:"core_locked,omitempty"`
	Category   string `json:"category,omitempty"`
	Source     string `json:"source,omitempty"`
}

// ExportBuiltinSnapshotOutput is the JSON response for GET /api/v1/extensions/builtin/snapshot.
type ExportBuiltinSnapshotOutput struct {
	Body struct {
		SchemaVersion  string                       `json:"schema_version"`
		ExportedAt     time.Time                    `json:"exported_at"`
		Mode           string                       `json:"mode"`
		ActivePresetID string                       `json:"active_preset_id,omitempty"`
		Modules        []BuiltinModuleSnapshotEntry `json:"modules"`
	}
}

// RestoreBuiltinSnapshotInput is the request payload for POST /api/v1/extensions/builtin/snapshot.
type RestoreBuiltinSnapshotInput struct {
	DryRunQuery bool `query:"dry_run" doc:"Preview snapshot changes without mutating runtime or database state"`
	Body        struct {
		SchemaVersion  string                       `json:"schema_version,omitempty" doc:"Snapshot schema version (expected fdbase.builtin-snapshot/v1)"`
		Mode           string                       `json:"mode,omitempty" doc:"Source instance mode captured in snapshot (informational)"`
		ActivePresetID string                       `json:"active_preset_id,omitempty" doc:"Optional active preset ID to persist when restoring"`
		Modules        []BuiltinModuleSnapshotEntry `json:"modules" required:"true" doc:"Target built-in module enabled states"`
		DryRun         bool                         `json:"dry_run,omitempty" doc:"When true, computes diff and validations without mutating state"`
	}
}

// RestoreBuiltinSnapshotOutput is the JSON response for POST /api/v1/extensions/builtin/snapshot.
type RestoreBuiltinSnapshotOutput struct {
	Body struct {
		SchemaVersion     string   `json:"schema_version"`
		DryRun            bool     `json:"dry_run"`
		Mode              string   `json:"mode"`
		ActivePresetID    string   `json:"active_preset_id,omitempty"`
		Enabled           []string `json:"enabled"`
		Disabled          []string `json:"disabled"`
		Unchanged         []string `json:"unchanged"`
		SkippedUnknown    []string `json:"skipped_unknown"`
		UIManifestVersion uint64   `json:"ui_manifest_version"`
	}
}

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

	huma.Register(api, huma.Operation{
		OperationID: "export-builtin-modules-snapshot",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/builtin/snapshot",
		Summary:     "Export portable runtime built-in module snapshot (mode, active_preset_id, enabled states; Owner/Admin only)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ExportBuiltinSnapshotOutput, error) {
		return h.handleExportSnapshot(ctx)
	})

	huma.Register(api, huma.Operation{
		OperationID: "restore-builtin-modules-snapshot",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/builtin/snapshot",
		Summary:     "Restore built-in module states from snapshot with dry_run support (Owner/Admin only, never drops tables)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RestoreBuiltinSnapshotInput) (*RestoreBuiltinSnapshotOutput, error) {
		return h.handleRestoreSnapshot(ctx, in)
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

func resolveSnapshotMode(ctx context.Context, principal coreauth.Principal) string {
	if m := strings.TrimSpace(principal.Org.Mode); m != "" {
		return coreauth.NormalizeMode(m)
	}
	if p, ok := coreauth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.Mode) != "" {
		return coreauth.NormalizeMode(p.Org.Mode)
	}
	return coreauth.DefaultOrgMode
}

func (h *BuiltinToggleHandler) handleExportSnapshot(ctx context.Context) (*ExportBuiltinSnapshotOutput, error) {
	principal, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
	if err != nil {
		return nil, err
	}
	ctrl, err := h.requireController()
	if err != nil {
		return nil, err
	}
	items, err := ctrl.ListBuiltinModules(ctx)
	if err != nil {
		return nil, mapBuiltinToggleErr(err)
	}
	activePresetID := ""
	if full, ok := ctrl.(*extruntime.BuiltinModuleController); ok && full != nil {
		if presetID, pErr := full.ActivePreset(ctx); pErr == nil {
			activePresetID = strings.TrimSpace(presetID)
		}
	}

	entries := make([]BuiltinModuleSnapshotEntry, 0, len(items))
	for _, item := range items {
		entries = append(entries, BuiltinModuleSnapshotEntry{
			Slug:       item.Slug,
			Enabled:    item.Enabled,
			CoreLocked: item.CoreLocked,
			Category:   item.Category,
			Source:     item.Source,
		})
	}
	mode := resolveSnapshotMode(ctx, principal)

	h.recordBuiltinSnapshotAudit(ctx, "extension.builtin.snapshot.exported", map[string]any{
		"schema_version":   BuiltinSnapshotSchemaVersionV1,
		"mode":             mode,
		"active_preset_id": activePresetID,
		"module_count":     len(entries),
	})

	out := &ExportBuiltinSnapshotOutput{}
	out.Body.SchemaVersion = BuiltinSnapshotSchemaVersionV1
	out.Body.ExportedAt = time.Now().UTC()
	out.Body.Mode = mode
	out.Body.ActivePresetID = activePresetID
	out.Body.Modules = entries
	return out, nil
}

func (h *BuiltinToggleHandler) handleRestoreSnapshot(ctx context.Context, in *RestoreBuiltinSnapshotInput) (*RestoreBuiltinSnapshotOutput, error) {
	principal, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
	if err != nil {
		return nil, err
	}
	ctrl, err := h.requireController()
	if err != nil {
		return nil, err
	}

	schemaVer := strings.TrimSpace(in.Body.SchemaVersion)
	if schemaVer != "" && schemaVer != BuiltinSnapshotSchemaVersionV1 {
		return nil, httpx.NewCodedError(
			http.StatusBadRequest,
			"INVALID_SNAPSHOT_SCHEMA",
			fmt.Sprintf("unsupported snapshot schema_version %q (expected %q)", schemaVer, BuiltinSnapshotSchemaVersionV1),
		)
	}

	currentItems, err := ctrl.ListBuiltinModules(ctx)
	if err != nil {
		return nil, mapBuiltinToggleErr(err)
	}
	currentBySlug := make(map[string]extruntime.BuiltinModuleState, len(currentItems))
	for _, item := range currentItems {
		currentBySlug[strings.ToLower(strings.TrimSpace(item.Slug))] = item
	}

	fullCtrl, hasFullCtrl := ctrl.(*extruntime.BuiltinModuleController)
	resolveCanonical := func(raw string) (string, bool) {
		trimmed := strings.ToLower(strings.TrimSpace(raw))
		if trimmed == "" {
			return "", false
		}
		if hasFullCtrl && fullCtrl != nil {
			return fullCtrl.ResolveSlug(trimmed)
		}
		if _, exists := currentBySlug[trimmed]; exists {
			return trimmed, true
		}
		return "", false
	}

	skippedSet := make(map[string]struct{})
	skippedUnknown := make([]string, 0)
	desiredOrder := make([]string, 0, len(in.Body.Modules))
	desiredEnabled := make(map[string]bool, len(in.Body.Modules))

	for _, mod := range in.Body.Modules {
		rawSlug := strings.TrimSpace(mod.Slug)
		canonical, ok := resolveCanonical(rawSlug)
		if !ok {
			if rawSlug != "" {
				normRaw := strings.ToLower(rawSlug)
				if _, seen := skippedSet[normRaw]; !seen {
					skippedSet[normRaw] = struct{}{}
					skippedUnknown = append(skippedUnknown, rawSlug)
				}
			}
			continue
		}
		cur, exists := currentBySlug[canonical]
		if !exists {
			if _, seen := skippedSet[canonical]; !seen {
				skippedSet[canonical] = struct{}{}
				skippedUnknown = append(skippedUnknown, rawSlug)
			}
			continue
		}
		if cur.CoreLocked && !mod.Enabled {
			return nil, httpx.NewCodedError(
				http.StatusConflict,
				"MODULE_CORE_LOCKED",
				fmt.Sprintf("core-locked module %q cannot be disabled by snapshot", canonical),
			)
		}
		if _, already := desiredEnabled[canonical]; !already {
			desiredOrder = append(desiredOrder, canonical)
		}
		desiredEnabled[canonical] = mod.Enabled
	}

	toEnable := make([]string, 0)
	toDisable := make([]string, 0)
	unchanged := make([]string, 0)
	for _, slug := range desiredOrder {
		cur := currentBySlug[slug]
		target := desiredEnabled[slug]
		switch {
		case cur.CoreLocked:
			unchanged = append(unchanged, slug)
		case cur.Enabled == target:
			unchanged = append(unchanged, slug)
		case target:
			toEnable = append(toEnable, slug)
		default:
			toDisable = append(toDisable, slug)
		}
	}
	sort.Strings(toEnable)
	sort.Strings(toDisable)
	sort.Strings(unchanged)
	sort.Strings(skippedUnknown)

	dryRun := in.DryRunQuery || in.Body.DryRun
	actor := httpx.CurrentActor(ctx)
	mode := resolveSnapshotMode(ctx, principal)
	targetPresetID := strings.TrimSpace(in.Body.ActivePresetID)

	activePresetID := ""
	if hasFullCtrl && fullCtrl != nil {
		if curPreset, pErr := fullCtrl.ActivePreset(ctx); pErr == nil {
			activePresetID = strings.TrimSpace(curPreset)
		}
	}

	if !dryRun {
		applyToggle := func(slug string, enabled bool) error {
			if hasFullCtrl && fullCtrl != nil {
				_, toggleErr := fullCtrl.SetBuiltinModuleEnabledWithSource(ctx, slug, enabled, actor.ID, "snapshot")
				return toggleErr
			}
			_, toggleErr := ctrl.SetBuiltinModuleEnabled(ctx, slug, enabled, actor.ID)
			return toggleErr
		}
		for _, slug := range toEnable {
			if toggleErr := applyToggle(slug, true); toggleErr != nil {
				return nil, mapBuiltinToggleErr(toggleErr)
			}
		}
		for _, slug := range toDisable {
			if toggleErr := applyToggle(slug, false); toggleErr != nil {
				return nil, mapBuiltinToggleErr(toggleErr)
			}
		}
		presetChanged := false
		if targetPresetID != "" && targetPresetID != activePresetID && hasFullCtrl && fullCtrl != nil {
			if pErr := fullCtrl.SetActivePreset(ctx, targetPresetID, actor.ID); pErr != nil {
				return nil, mapBuiltinToggleErr(pErr)
			}
			activePresetID = targetPresetID
			presetChanged = true
		}
		if h.Container != nil && (len(toEnable) > 0 || len(toDisable) > 0 || presetChanged) {
			h.Container.NotifyUIManifestChanged(ctx, "builtin-snapshot", true, "snapshot_restored")
		}
	} else if targetPresetID != "" {
		activePresetID = targetPresetID
	}

	var manifestVer uint64
	if h.Container != nil {
		manifestVer = h.Container.UIManifestVersion()
	}

	auditAction := "extension.builtin.snapshot.restored"
	if dryRun {
		auditAction = "extension.builtin.snapshot.dry_run"
	}
	h.recordBuiltinSnapshotAudit(ctx, auditAction, map[string]any{
		"schema_version":      BuiltinSnapshotSchemaVersionV1,
		"dry_run":             dryRun,
		"mode":                mode,
		"active_preset_id":    activePresetID,
		"enabled":             toEnable,
		"disabled":            toDisable,
		"unchanged":           unchanged,
		"skipped_unknown":     skippedUnknown,
		"ui_manifest_version": manifestVer,
	})

	out := &RestoreBuiltinSnapshotOutput{}
	out.Body.SchemaVersion = BuiltinSnapshotSchemaVersionV1
	out.Body.DryRun = dryRun
	out.Body.Mode = mode
	out.Body.ActivePresetID = activePresetID
	out.Body.Enabled = toEnable
	out.Body.Disabled = toDisable
	out.Body.Unchanged = unchanged
	out.Body.SkippedUnknown = skippedUnknown
	out.Body.UIManifestVersion = manifestVer
	return out, nil
}

func (h *BuiltinToggleHandler) recordBuiltinSnapshotAudit(ctx context.Context, action string, detail map[string]any) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: "builtin_snapshot",
		TargetID:   "instance",
		Detail:     detail,
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
	})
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
