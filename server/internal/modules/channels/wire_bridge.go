package channels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// BindWireChannels bridges `channel.inbound` and `channel.ping` on the unified `ext/wire` v2 Hub
// directly into `lookupService` (`modules/channels`), eliminating the split-hub gap between
// `/api/v1/ext/wire/ws` and legacy `/api/v1/ext/channels/{slug}/ws`.
func BindWireChannels(hub *extwire.Hub, lookupService func() (*Service, bool)) {
	if hub == nil {
		return
	}
	hub.SetMethodHandler(extwire.MethodChannelPing, func(_ context.Context, _ *extwire.Peer, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
		var in bridge.ChannelPingParams
		if len(params) > 0 {
			_ = json.Unmarshal(params, &in)
		}
		ts := in.TS
		if ts <= 0 {
			ts = time.Now().UTC().UnixMilli()
		}
		out, err := json.Marshal(bridge.ChannelPingResult{Pong: true, TS: ts})
		return out, nil, err
	})
	hub.SetMethodHandler(extwire.MethodChannelInbound, func(ctx context.Context, peer *extwire.Peer, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
		if peer == nil || strings.TrimSpace(peer.PluginSlug()) == "" {
			return nil, nil, &extwire.RPCError{Code: extwire.CodeInvalidRequest, Message: "channel plugin must register before sending channel.inbound"}
		}
		slug := strings.TrimSpace(peer.PluginSlug())
		var in bridge.ChannelInboundParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, nil, &extwire.RPCError{Code: extwire.CodeInvalidParams, Message: "invalid channel.inbound params: " + err.Error()}
		}
		if lookupService == nil {
			return nil, nil, &extwire.RPCError{Code: extwire.CodeInternalError, Message: "cordis container unavailable"}
		}
		chSvc, ok := lookupService()
		if !ok || chSvc == nil {
			return nil, nil, &extwire.RPCError{Code: extwire.CodeMethodNotFound, Message: "channels module is not enabled on this host"}
		}
		ev := convertWireChannelInboundToPluginEvent(slug, in)
		ack, err := chSvc.HandlePluginEvent(ctx, slug, ev)
		if err != nil {
			return nil, nil, &extwire.RPCError{Code: extwire.CodeInternalError, Message: err.Error()}
		}
		resBytes, mErr := json.Marshal(bridge.ChannelInboundResult{
			OK:             true,
			Status:         ack.Status,
			ConversationID: ack.ConversationID,
			MessageSeq:     ack.MessageSeq,
			ApprovalID:     ack.ApprovalID,
			Decision:       ack.Decision,
			AttachmentURIs: ack.AttachmentURIs,
		})
		return resBytes, nil, mErr
	})
}

// MountWireChannelDriver provides an extsdk.ChannelDriver backed by hub.Call(channel.outbound)
// on scope whenever a newly registered wire v2 plugin advertises channel capabilities.
func MountWireChannelDriver(hub *extwire.Hub, slug string, scope *extruntime.Scope, params *extwire.RegisterParams) {
	if hub == nil || scope == nil || params == nil {
		return
	}
	isChannel := strings.HasPrefix(slug, "channel-")
	if !isChannel {
		for _, c := range params.Capabilities {
			if c == extwire.MethodChannelOutbound || strings.HasPrefix(c, "channel.") {
				isChannel = true
				break
			}
		}
	}
	if !isChannel && params.Manifest != nil {
		for _, p := range params.Manifest.Provides {
			if p == "cap.channel.driver/v1" || strings.HasPrefix(p, "ext.channel.") {
				isChannel = true
				break
			}
		}
	}
	if !isChannel {
		return
	}
	targetScope := scope
	if scope.PluginSlug() != "" && scope.Container() != nil {
		capScope := scope.Container().RootScope().Fork("wire-channel-driver:"+slug, extsdk.ScopeLevelHost)
		scope.Defer(func(ctx context.Context) error {
			return capScope.Dispose(ctx)
		})
		targetScope = capScope
	}
	drv := &wireHubChannelDriver{hub: hub, slug: slug}
	_, _ = extruntime.ProvideE(targetScope, extruntime.CapChannelDriver, extsdk.ChannelDriver(drv))
}

func convertWireChannelInboundToPluginEvent(slug string, params bridge.ChannelInboundParams) PluginEvent {
	var rawMeta struct {
		EventType         string `json:"event_type"`
		Type              string `json:"type"`
		Adapter           string `json:"adapter"`
		DeliveryID        string `json:"delivery_id"`
		SpaceSlug         string `json:"space_slug"`
		ExternalMessageID string `json:"external_message_id"`
		IsGroup           bool   `json:"is_group"`
		GroupSpaceID      string `json:"group_space_id"`
		CardID            string `json:"card_id"`
		ActionID          string `json:"action_id"`
		CallbackToken     string `json:"callback_token"`
		Note              string `json:"note"`
	}
	if len(params.RawEvent) > 0 && string(params.RawEvent) != "null" {
		_ = json.Unmarshal(params.RawEvent, &rawMeta)
	}
	evType := EventTypeInboundMessage
	if strings.TrimSpace(rawMeta.CallbackToken) != "" ||
		strings.EqualFold(strings.TrimSpace(rawMeta.EventType), EventTypeCardAction) ||
		strings.EqualFold(strings.TrimSpace(rawMeta.Type), EventTypeCardAction) {
		evType = EventTypeCardAction
	}
	channelHint := strings.TrimSpace(params.ChannelID)
	if channelHint == "" {
		channelHint = strings.TrimSpace(rawMeta.Adapter)
	}
	if channelHint == "" {
		channelHint = slug
	}
	extMsgID := strings.TrimSpace(rawMeta.ExternalMessageID)
	if extMsgID == "" {
		extMsgID = strings.TrimSpace(rawMeta.DeliveryID)
	}
	srcDriver := strings.TrimSpace(rawMeta.Adapter)
	if srcDriver == "" {
		srcDriver = strings.TrimPrefix(slug, "channel-")
	}
	return PluginEvent{
		DeliveryID:        strings.TrimSpace(rawMeta.DeliveryID),
		Type:              evType,
		ChannelHint:       channelHint,
		SourceDriver:      srcDriver,
		SpaceSlug:         strings.TrimSpace(rawMeta.SpaceSlug),
		ExternalThreadKey: strings.TrimSpace(params.ExternalThreadID),
		ExternalMessageID: extMsgID,
		SenderHandle:      strings.TrimSpace(params.ExternalUserID),
		SenderName:        strings.TrimSpace(params.SenderName),
		IsGroup:           rawMeta.IsGroup,
		GroupSpaceID:      strings.TrimSpace(rawMeta.GroupSpaceID),
		ContentMarkdown:   params.Text,
		Attachments:       params.Attachments,
		CardID:            strings.TrimSpace(rawMeta.CardID),
		ActionID:          strings.TrimSpace(rawMeta.ActionID),
		CallbackToken:     strings.TrimSpace(rawMeta.CallbackToken),
		Note:              strings.TrimSpace(rawMeta.Note),
		OccurredAt:        time.Now().UTC(),
	}
}

type wireHubChannelDriver struct {
	hub  *extwire.Hub
	slug string
}

func (d *wireHubChannelDriver) DriverName() string { return d.slug }

func (d *wireHubChannelDriver) SendCard(ctx context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	return d.dispatchOutbound(ctx, threadKey, "", card)
}

func (d *wireHubChannelDriver) UpdateCard(ctx context.Context, threadKey, externalMsgID string, card *extsdk.AbstractCardIR) error {
	_, err := d.dispatchOutbound(ctx, threadKey, externalMsgID, card)
	return err
}

func (d *wireHubChannelDriver) dispatchOutbound(ctx context.Context, threadKey, replyTo string, card *extsdk.AbstractCardIR) (string, error) {
	if d == nil || d.hub == nil {
		return "", errors.New("wire hub unavailable")
	}
	payload, err := json.Marshal(bridge.ChannelOutboundParams{
		DeliveryID: uuid.NewString(),
		ChannelID:  d.slug,
		Target:     strings.TrimSpace(threadKey),
		Card:       card,
		ReplyTo:    strings.TrimSpace(replyTo),
	})
	if err != nil {
		return "", err
	}
	raw, _, err := d.hub.Call(ctx, d.slug, extwire.MethodChannelOutbound, payload)
	if err != nil {
		return "", err
	}
	var out bridge.ChannelOutboundResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &out); err != nil {
			return "", fmt.Errorf("decode channel.outbound result: %w", err)
		}
	}
	if !out.OK && strings.TrimSpace(out.Error) != "" {
		return out.ExternalMessageID, errors.New(out.Error)
	}
	return out.ExternalMessageID, nil
}
