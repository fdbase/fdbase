// Package channelkit provides a unified Wire v2 runtime helper for FDBase IM channel plugins
// (Feishu, WeCom, DingTalk, Slack, Teams, Telegram, Discord, WhatsApp, Email, WeChat Clawbot).
//
// It composes extsdk/wireclient (reconnect-by-default) and extsdk/netsec (CONNECT-proxy-aware
// SSRF-hardened outbound HTTP) so every IM channel plugin shares one hardened runtime.
package channelkit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// Standard Wire v2 IM channel RPC method names.
const (
	MethodChannelSendCard   = "channel.send_card"
	MethodChannelUpdateCard = "channel.update_card"
	MethodChannelInbound    = "channel.inbound"
)

// SendCardParams is the Wire v2 request payload for `channel.send_card`.
type SendCardParams struct {
	ThreadKey string                 `json:"thread_key"`
	ChannelID string                 `json:"channel_id,omitempty"`
	Card      *extsdk.AbstractCardIR `json:"card"`
	Metadata  map[string]string      `json:"metadata,omitempty"`
}

// SendCardResult is the Wire v2 response payload for `channel.send_card`.
type SendCardResult struct {
	ExternalMessageID string `json:"external_message_id"`
}

// UpdateCardParams is the Wire v2 request payload for `channel.update_card`.
type UpdateCardParams struct {
	ThreadKey         string                 `json:"thread_key"`
	ExternalMessageID string                 `json:"external_message_id"`
	Card              *extsdk.AbstractCardIR `json:"card"`
}

// InboundEventParams carries a normalized inbound IM message or card action from plugin -> host.
type InboundEventParams struct {
	Driver        string            `json:"driver"`
	ThreadKey     string            `json:"thread_key"`
	ExternalMsgID string            `json:"external_msg_id,omitempty"`
	SenderID      string            `json:"sender_id"`
	SenderName    string            `json:"sender_name,omitempty"`
	Text          string            `json:"text,omitempty"`
	CallbackToken string            `json:"callback_token,omitempty"`
	Metadata      map[string]string `json:"metadata,omitempty"`
}

// Adapter is implemented by each individual IM channel plugin (e.g. channel-slack, channel-dingtalk).
type Adapter interface {
	DriverName() string
	SendCard(ctx context.Context, params SendCardParams) (string, error)
	UpdateCard(ctx context.Context, params UpdateCardParams) error
}

// WebhookAdapter is optionally implemented by adapters that handle inbound platform webhooks via `http.invoke`.
type WebhookAdapter interface {
	HandleWebhook(ctx context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error)
}

// HealthAdapter is optionally implemented by adapters that expose custom health checks.
type HealthAdapter interface {
	Health(ctx context.Context) extsdk.HealthStatus
}

// Config configures a channelkit.Runtime.
type Config struct {
	Wire          wireclient.Config
	EgressDomains []string
	AllowPrivate  bool
	HTTPTimeout   time.Duration
}

// Runtime hosts an IM Channel Adapter on top of extsdk/wireclient and extsdk/netsec.
type Runtime struct {
	client     *wireclient.Client
	httpClient *http.Client
	adapter    Adapter
}

// NewRuntime wires adapter into a hardened Wire v2 channel runtime.
func NewRuntime(cfg Config, adapter Adapter) (*Runtime, error) {
	if adapter == nil {
		return nil, errors.New("channelkit: adapter is nil")
	}
	if strings.TrimSpace(adapter.DriverName()) == "" {
		return nil, errors.New("channelkit: adapter DriverName() must be non-empty")
	}
	if cfg.Wire.Slug == "" {
		cfg.Wire.Slug = "channel-" + strings.TrimSpace(adapter.DriverName())
	}

	hc := netsec.NewHardenedHTTPClient(netsec.DialOptions{
		AllowPrivate: cfg.AllowPrivate,
		AllowDomains: cfg.EgressDomains,
	}, cfg.HTTPTimeout)

	if !cfg.Wire.DisableReconnect {
		cfg.Wire.Reconnect = true
	}
	client := wireclient.New(cfg.Wire)
	rt := &Runtime{
		client:     client,
		httpClient: hc,
		adapter:    adapter,
	}

	client.HandleMethod(MethodChannelSendCard, rt.handleSendCard)
	client.HandleMethod(MethodChannelUpdateCard, rt.handleUpdateCard)
	if wh, ok := adapter.(WebhookAdapter); ok {
		client.HandleHTTP(wh.HandleWebhook)
	}
	if ha, ok := adapter.(HealthAdapter); ok {
		client.HandleHealth(ha.Health)
	}
	return rt, nil
}

// Client returns the underlying Wire v2 client.
func (r *Runtime) Client() *wireclient.Client { return r.client }

// HTTPClient returns the SSRF-hardened, CONNECT-proxy-aware outbound HTTP client for upstream IM API calls.
func (r *Runtime) HTTPClient() *http.Client { return r.httpClient }

// Run connects and serves the channel runtime until ctx is canceled.
func (r *Runtime) Run(ctx context.Context) error {
	return r.client.Run(ctx)
}

// EmitInbound delivers a normalized inbound IM event to the FDBase host over Wire v2.
func (r *Runtime) EmitInbound(ctx context.Context, evt InboundEventParams) error {
	if evt.Driver == "" {
		evt.Driver = r.adapter.DriverName()
	}
	if len(evt.CallbackToken) > extsdk.MaxCallbackTokenBytes {
		return fmt.Errorf("channelkit: callback_token exceeds %d bytes", extsdk.MaxCallbackTokenBytes)
	}
	return r.client.Notify(ctx, MethodChannelInbound, evt)
}

func (r *Runtime) handleSendCard(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	var p SendCardParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "invalid channel.send_card params: " + err.Error()}
	}
	if strings.TrimSpace(p.ThreadKey) == "" || p.Card == nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "thread_key and card are required"}
	}
	if err := p.Card.Validate(); err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "invalid AbstractCardIR: " + err.Error()}
	}
	msgID, err := r.adapter.SendCard(ctx, p)
	if err != nil {
		return nil, err
	}
	return json.Marshal(SendCardResult{ExternalMessageID: msgID})
}

func (r *Runtime) handleUpdateCard(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	var p UpdateCardParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "invalid channel.update_card params: " + err.Error()}
	}
	if strings.TrimSpace(p.ThreadKey) == "" || strings.TrimSpace(p.ExternalMessageID) == "" || p.Card == nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "thread_key, external_message_id, and card are required"}
	}
	if err := p.Card.Validate(); err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "invalid AbstractCardIR: " + err.Error()}
	}
	if err := r.adapter.UpdateCard(ctx, p); err != nil {
		return nil, err
	}
	return json.RawMessage(`{"ok":true}`), nil
}
