package channels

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
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	corechannels "github.com/fdbase/fdbase/server/internal/modules/channels"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, corechannels.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, corechannels.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, corechannels.ErrRiskAckRequired):
			return http.StatusBadRequest, "RISK_ACK_REQUIRED"
		case errors.Is(err, corechannels.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, corechannels.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Channels CRUD and unified Reverse WS / Mode B HMAC Webhook endpoints.
type Handler struct {
	Auth     *auth.Service
	Channels *corechannels.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

type ListChannelsOutput struct {
	Body struct {
		Items []corechannels.Channel `json:"items"`
	}
}

type CreateChannelBodyInput struct {
	Body struct {
		Kind              string          `json:"kind" minLength:"1"`
		Driver            string          `json:"driver" minLength:"1"`
		Transport         string          `json:"transport" minLength:"1"`
		Slug              string          `json:"slug" minLength:"1"`
		Name              string          `json:"name" minLength:"1"`
		PluginEndpointURL string          `json:"plugin_endpoint_url,omitempty"`
		ManifestJSON      json.RawMessage `json:"manifest_json,omitempty"`
		Credentials       map[string]any  `json:"credentials,omitempty"`
		WebhookSecret     string          `json:"webhook_secret,omitempty"`
		RiskLevel         string          `json:"risk_level,omitempty"`
		RiskAck           bool            `json:"risk_ack,omitempty"`
		Enabled           bool            `json:"enabled,omitempty"`
	}
}

type UpdateChannelBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Name              *string          `json:"name,omitempty"`
		PluginEndpointURL *string          `json:"plugin_endpoint_url,omitempty"`
		ManifestJSON      *json.RawMessage `json:"manifest_json,omitempty"`
		Credentials       map[string]any   `json:"credentials,omitempty"`
		ClearCredentials  bool             `json:"clear_credentials,omitempty"`
		WebhookSecret     *string          `json:"webhook_secret,omitempty"`
		RiskLevel         *string          `json:"risk_level,omitempty"`
		RiskAck           *bool            `json:"risk_ack,omitempty"`
		Enabled           *bool            `json:"enabled,omitempty"`
	}
}

type ChannelOutput struct {
	Body corechannels.Channel
}

type ChannelTestOutput struct {
	Body corechannels.ChannelTestResult
}

func (h *Handler) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	// Canonical JSON-RPC 2.0 Reverse WebSocket control plane endpoint for independent channel plugins.
	r.Get("/api/v1/ext/channels/{slug}/ws", h.handleChannelPluginWS)
	// Legacy path alias + Mode B HMAC Webhook endpoint.
	r.Get("/api/v1/channels/plugins/{slug}/ws", h.handleChannelPluginWS)
	r.Post("/api/v1/channels/plugins/{slug}/events", h.handleChannelPluginWebhook)
	r.Post("/api/v1/ext/channels/{slug}/events", h.handleChannelPluginWebhook)
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-channels",
		Method:      http.MethodGet,
		Path:        "/api/v1/channels",
		Summary:     "List 3 builtin channels and v1.0 plugin channels with redacted credential masks",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, _ *struct{}) (*ListChannelsOutput, error) {
		if h.Channels == nil {
			out := &ListChannelsOutput{}
			out.Body.Items = []corechannels.Channel{}
			return out, nil
		}
		items, err := h.Channels.Store().List(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []corechannels.Channel{}
		}
		if hub := h.Channels.Hub(); hub != nil {
			for i := range items {
				items[i].Connected = hub.IsConnected(items[i].Slug)
			}
		}
		out := &ListChannelsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-channel",
		Method:        http.MethodPost,
		Path:          "/api/v1/channels",
		Summary:       "Register a builtin or external Channel Plugin Protocol v1.0 channel",
		Tags:          []string{"Channels"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateChannelBodyInput) (*ChannelOutput, error) {
		if h.Channels == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "channels service requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		ch, err := h.Channels.Store().Create(ctx, corechannels.CreateChannelInput{
			OrgID:             httpx.CurrentOrgID(ctx),
			Kind:              in.Body.Kind,
			Driver:            in.Body.Driver,
			Transport:         in.Body.Transport,
			Slug:              in.Body.Slug,
			Name:              in.Body.Name,
			PluginEndpointURL: in.Body.PluginEndpointURL,
			ManifestJSON:      in.Body.ManifestJSON,
			Credentials:       in.Body.Credentials,
			WebhookSecret:     in.Body.WebhookSecret,
			RiskLevel:         in.Body.RiskLevel,
			RiskAck:           in.Body.RiskAck,
			Enabled:           in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ChannelOutput{Body: ch}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-channel",
		Method:      http.MethodPatch,
		Path:        "/api/v1/channels/{id}",
		Summary:     "Update an existing messaging channel (enable/disable, rename, rotate credentials or webhook secret)",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *UpdateChannelBodyInput) (*ChannelOutput, error) {
		if h.Channels == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "channels service requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		ch, err := h.Channels.Store().Update(ctx, corechannels.UpdateChannelInput{
			OrgID:             httpx.CurrentOrgID(ctx),
			ID:                in.ID,
			Name:              in.Body.Name,
			PluginEndpointURL: in.Body.PluginEndpointURL,
			ManifestJSON:      in.Body.ManifestJSON,
			Credentials:       in.Body.Credentials,
			ClearCredentials:  in.Body.ClearCredentials,
			WebhookSecret:     in.Body.WebhookSecret,
			RiskLevel:         in.Body.RiskLevel,
			RiskAck:           in.Body.RiskAck,
			Enabled:           in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if hub := h.Channels.Hub(); hub != nil {
			ch.Connected = hub.IsConnected(ch.Slug)
		}
		return &ChannelOutput{Body: ch}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-channel",
		Method:      http.MethodPost,
		Path:        "/api/v1/channels/{id}/test",
		Summary:     "Run a non-destructive connectivity and configuration self-check for a configured channel",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ChannelTestOutput, error) {
		if h.Channels == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "channels service requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		res, err := h.Channels.TestChannel(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ChannelTestOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-channel",
		Method:      http.MethodDelete,
		Path:        "/api/v1/channels/{id}",
		Summary:     "Delete a configured messaging channel",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Channels == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "channels service requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if err := h.Channels.Store().Delete(ctx, httpx.CurrentOrgID(ctx), in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})
}

func (h *Handler) handleChannelPluginWS(w http.ResponseWriter, r *http.Request) {
	if h.Channels == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "channels service unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if err := h.Channels.AcceptPluginWS(w, r, slug); err != nil {
		return
	}
}

func (h *Handler) handleChannelPluginWebhook(w http.ResponseWriter, r *http.Request) {
	if h.Channels == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "channels service unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	body, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read webhook body")
		return
	}
	tsHeader := r.Header.Get(bridge.HeaderTimestamp)
	sigHeader := r.Header.Get(bridge.HeaderSignature)
	deliveryID := r.Header.Get(bridge.HeaderDeliveryID)

	ack, err := h.Channels.VerifyAndHandleWebhook(r.Context(), slug, tsHeader, sigHeader, deliveryID, body)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(ack)
}
