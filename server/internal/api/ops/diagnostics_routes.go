package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
)

type DiagnosticsPreferencesOutput struct {
	Body coreops.DiagnosticsPreferences
}

type UpdateDiagnosticsPreferencesInput struct {
	Body coreops.DiagnosticsPreferencesPatch
}

type TelemetryPreviewOutput struct {
	Body coreops.TelemetryPayload
}

type RecentCrashesOutput struct {
	Body struct {
		Items []coreops.CrashReport `json:"items"`
	}
}

type SubmitCrashInput struct {
	Body coreops.CrashReportInput
}

type SubmitCrashOutput struct {
	Body coreops.CrashSubmitResult
}

type SubmitFeedbackInput struct {
	Body coreops.FeedbackInput
}

type SubmitFeedbackOutput struct {
	Body coreops.FeedbackResult
}

func (h *Handler) registerDiagnosticsRawRoutes(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPost, "/api/v1/ops/feedback/offline-bundle", h.handleOfflineFeedbackBundle)
}

func (h *Handler) handleOfflineFeedbackBundle(w http.ResponseWriter, r *http.Request) {
	if h.Diagnostics == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "diagnostics service unavailable")
		return
	}
	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 12*1024*1024))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read feedback payload")
		return
	}
	var in coreops.FeedbackInput
	if err := json.Unmarshal(bodyBytes, &in); err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid feedback JSON payload")
		return
	}

	stamp := time.Now().UTC().Format("2006-01-02")
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="fdbase-feedback-%s.zip"`, stamp))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if err := h.Diagnostics.BuildOfflineFeedbackBundle(r.Context(), w, httpx.CurrentOrgID(r.Context()), in); err != nil {
		if errors.Is(err, coreops.ErrInvalidFeedbackInput) {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, err.Error())
			return
		}
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) registerDiagnosticsHumaRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-diagnostics-preferences",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/diagnostics/preferences",
		Summary:     "Get effective diagnostics, crash reporting, and transparent opt-out telemetry preferences",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*DiagnosticsPreferencesOutput, error) {
		if h.Diagnostics == nil {
			return &DiagnosticsPreferencesOutput{Body: coreops.DiagnosticsPreferences{
				OfflineMode:           false,
				CrashReportingEnabled: false,
				TelemetryEnabled:      false,
			}}, nil
		}
		prefs := h.Diagnostics.GetPreferences()
		// Non-admin callers do not need internal ingest URL details.
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			prefs.IngestURL = ""
		}
		return &DiagnosticsPreferencesOutput{Body: prefs}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-diagnostics-preferences",
		Method:      http.MethodPatch,
		Path:        "/api/v1/ops/diagnostics/preferences",
		Summary:     "Update crash reporting and anonymous product telemetry preferences (Admin/Owner)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *UpdateDiagnosticsPreferencesInput) (*DiagnosticsPreferencesOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Diagnostics == nil {
			return nil, huma.Error503ServiceUnavailable("diagnostics service unavailable")
		}
		prefs, err := h.Diagnostics.UpdatePreferences(in.Body)
		if err != nil {
			return nil, huma.Error500InternalServerError(err.Error())
		}
		return &DiagnosticsPreferencesOutput{Body: prefs}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reset-diagnostics-install-id",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/diagnostics/reset-id",
		Summary:     "Rotate the anonymous random install_id used for diagnostics and telemetry (Admin/Owner)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*DiagnosticsPreferencesOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Diagnostics == nil {
			return nil, huma.Error503ServiceUnavailable("diagnostics service unavailable")
		}
		prefs, err := h.Diagnostics.ResetInstallID()
		if err != nil {
			return nil, huma.Error500InternalServerError(err.Error())
		}
		return &DiagnosticsPreferencesOutput{Body: prefs}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-diagnostics-telemetry",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/diagnostics/telemetry-preview",
		Summary:     "Inspect the exact anonymized telemetry JSON payload before transmission (Admin/Owner)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*TelemetryPreviewOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Diagnostics == nil {
			return nil, huma.Error503ServiceUnavailable("diagnostics service unavailable")
		}
		return &TelemetryPreviewOutput{Body: h.Diagnostics.BuildTelemetryPreview(ctx)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-recent-crashes",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/diagnostics/crashes",
		Summary:     "List recently captured redacted server and client crash reports (Admin/Owner)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*RecentCrashesOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Diagnostics == nil {
			return &RecentCrashesOutput{Body: struct {
				Items []coreops.CrashReport `json:"items"`
			}{Items: []coreops.CrashReport{}}}, nil
		}
		out := &RecentCrashesOutput{}
		out.Body.Items = h.Diagnostics.ListRecentCrashes()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "submit-client-crash",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/crashes",
		Summary:     "Record and optionally forward a redacted client crash report or supplemental user note",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *SubmitCrashInput) (*SubmitCrashOutput, error) {
		if h.Diagnostics == nil {
			return nil, huma.Error503ServiceUnavailable("diagnostics service unavailable")
		}
		res, err := h.Diagnostics.SubmitClientCrash(ctx, in.Body)
		if err != nil {
			if errors.Is(err, coreops.ErrInvalidCrashInput) {
				return nil, huma.Error400BadRequest(err.Error())
			}
			// Crash is still persisted locally even if upstream ingest is temporarily unreachable.
			if res.SavedLocally {
				return &SubmitCrashOutput{Body: res}, nil
			}
			return nil, huma.Error502BadGateway(err.Error())
		}
		return &SubmitCrashOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "submit-user-feedback",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/feedback",
		Summary:     "Submit user-initiated help request or bug feedback with optional screenshots and redacted diagnostics",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *SubmitFeedbackInput) (*SubmitFeedbackOutput, error) {
		if h.Diagnostics == nil {
			return nil, huma.Error503ServiceUnavailable("diagnostics service unavailable")
		}
		res, err := h.Diagnostics.SubmitFeedback(ctx, httpx.CurrentOrgID(ctx), in.Body)
		if err != nil {
			if errors.Is(err, coreops.ErrInvalidFeedbackInput) {
				return nil, huma.Error400BadRequest(err.Error())
			}
			if errors.Is(err, coreops.ErrDiagnosticsOfflineExportRequired) {
				return &SubmitFeedbackOutput{Body: res}, nil
			}
			return nil, huma.Error502BadGateway(err.Error())
		}
		return &SubmitFeedbackOutput{Body: res}, nil
	})
}
