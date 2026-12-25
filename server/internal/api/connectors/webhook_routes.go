package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modconnectors "github.com/fdbase/fdbase/server/internal/modules/connectors"
)

type RotateWebhookTokenOutput struct {
	Body modconnectors.RotateWebhookTokenResult
}

type ListConflictsInput struct {
	ID     string `path:"id"`
	Status string `query:"status"`
	Limit  int    `query:"limit" default:"50"`
	Offset int    `query:"offset" default:"0"`
}

type ListConflictsOutput struct {
	Body struct {
		Items []modconnectors.SyncConflict `json:"items"`
	}
}

type ResolveConflictInput struct {
	ID   string `path:"id"`
	Body struct {
		Resolution    string         `json:"resolution" minLength:"1"`
		MergedPayload map[string]any `json:"merged_payload,omitempty"`
	}
}

type SyncConflictOutput struct {
	Body modconnectors.SyncConflict
}

// handleIngestConnectorWebhook serves unauthenticated inbound CDC webhooks and GET challenge
// handshakes at `GET|POST /api/v1/webhooks/connectors/{token}` with:
//   - Hard <= 1 MiB body ceiling (413 PAYLOAD_TOO_LARGE)
//   - ±300s timestamp replay tolerance + delivery_id deduplication
//   - Sidecar signature verification returning 401 on forged/unverified requests
//   - Exact HTTP 200 text/plain responses (no JSON wrapping or trailing newline) for verified challenges.
func (h *Handler) handleIngestConnectorWebhook(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.Connectors == nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		return
	}
	var rawBody []byte
	if r.Body != nil {
		defer r.Body.Close()
		limited := io.LimitReader(r.Body, modconnectors.MaxWebhookBodyBytes+1)
		var err error
		rawBody, err = io.ReadAll(limited)
		if err != nil {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_INPUT", "failed to read webhook body")
			return
		}
		if len(rawBody) > modconnectors.MaxWebhookBodyBytes {
			httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "webhook payload exceeds 1 MiB limit")
			return
		}
	}

	headers := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) > 0 {
			headers[k] = vals[0]
		}
	}

	rawQuery := r.URL.Query()
	query := make(map[string]string, len(rawQuery))
	for k, vals := range rawQuery {
		if len(vals) > 0 {
			query[k] = vals[0]
		}
	}

	token := strings.TrimSpace(chi.URLParam(r, "token"))
	res, err := h.Connectors.IngestWebhook(r.Context(), modconnectors.IngestWebhookInput{
		Token:           token,
		Method:          r.Method,
		Query:           query,
		DeliveryID:      strings.TrimSpace(r.Header.Get("X-FDBase-Delivery-Id")),
		TimestampHeader: strings.TrimSpace(r.Header.Get("X-FDBase-Timestamp")),
		Headers:         headers,
		RawBody:         rawBody,
	})
	if err != nil {
		switch {
		case errors.Is(err, modconnectors.ErrWebhookPayloadTooLarge):
			httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", err.Error())
		case errors.Is(err, modconnectors.ErrWebhookUnauthorized):
			httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "WEBHOOK_UNAUTHORIZED", err.Error())
		case errors.Is(err, modconnectors.ErrWebhookReplay):
			httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "WEBHOOK_REPLAY", err.Error())
		case errors.Is(err, modconnectors.ErrSyncPaused):
			httpx.WriteCodedStatusError(w, http.StatusConflict, "CONNECTOR_SYNC_PAUSED", err.Error())
		case errors.Is(err, modconnectors.ErrSidecarUnavailable), errors.Is(err, modconnectors.ErrDatabaseRequired):
			httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", err.Error())
		default:
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		}
		return
	}

	if res.ChallengePlaintext != "" {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, res.ChallengePlaintext)
		return
	}
	if res.ResponseBody != "" && isPlainTextContentType(res.ResponseContentType) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, res.ResponseBody)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(res)
}

func isPlainTextContentType(ct string) bool {
	norm := strings.ToLower(strings.TrimSpace(ct))
	return norm == "text/plain" || strings.HasPrefix(norm, "text/plain;")
}

func (h *Handler) registerWebhookAndConflictHumaRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "rotate-connector-webhook-token",
		Method:      http.MethodPost,
		Path:        "/api/v1/connectors/sources/{id}/webhook/rotate",
		Summary:     "Generate or rotate the inbound CDC webhook URL token for a connector source",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *SourceIDInput) (*RotateWebhookTokenOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Connectors.RotateWebhookToken(ctx, httpx.CurrentOrgID(ctx), existing.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &RotateWebhookTokenOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resume-connector-sync",
		Method:      http.MethodPost,
		Path:        "/api/v1/connectors/sources/{id}/resume",
		Summary:     "Resume synchronization for a connector paused by the loop circuit breaker",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *SourceIDInput) (*SourceOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		resumed, err := h.Connectors.ResumeSync(ctx, httpx.CurrentOrgID(ctx), existing.ID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SourceOutput{Body: *resumed}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-connector-sync-conflicts",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/sources/{id}/conflicts",
		Summary:     "List concurrent sync conflicts queued for human arbitration",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ListConflictsInput) (*ListConflictsOutput, error) {
		if h.Connectors == nil {
			out := &ListConflictsOutput{}
			out.Body.Items = []modconnectors.SyncConflict{}
			return out, nil
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Connectors.ListSyncConflicts(ctx, modconnectors.ListSyncConflictsFilter{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     existing.SpaceID,
			ConnectorID: existing.ID,
			Status:      strings.TrimSpace(in.Status),
			Limit:       in.Limit,
			Offset:      in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListConflictsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-connector-sync-conflict",
		Method:      http.MethodPost,
		Path:        "/api/v1/connectors/conflicts/{id}/resolve",
		Summary:     "Resolve a queued concurrent sync conflict",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ResolveConflictInput) (*SyncConflictOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSyncConflict(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		resolved, err := h.Connectors.ResolveSyncConflict(ctx, httpx.CurrentOrgID(ctx), existing.ID, modconnectors.ResolveSyncConflictInput{
			Resolution:    in.Body.Resolution,
			MergedPayload: in.Body.MergedPayload,
			ActorID:       httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SyncConflictOutput{Body: *resolved}, nil
	})
}
