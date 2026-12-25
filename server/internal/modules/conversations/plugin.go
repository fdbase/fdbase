package conversations

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens provided by mod-conversations.
var (
	CapService                   = extruntime.NewToken[*Service]("mod.svc.conversations", "v2")
	CapHub                       = extruntime.NewToken[*Hub]("mod.svc.conversations_hub", "v2")
	CapRunnerRegistry            = extruntime.NewToken[*agent.RunnerRegistry]("mod.svc.runner_registry", "v2")
	CapRuntimeLister             = extruntime.NewToken[drivers.RuntimeLister]("mod.svc.runtime_lister", "v2")
	CapConversationRoomBridge    = extruntime.NewToken[contracts.ConversationRoomBridge]("mod.svc.conversation_room_bridge", "v2")
	CapProjectConversationBridge = extruntime.NewToken[contracts.ProjectConversationBridge]("mod.svc.project_conversation_bridge", "v2")
	CapConversationReadStore     = extruntime.NewToken[contracts.ConversationReadStore]("mod.svc.conversation_read_store", "v2")
	CapConversationEventPub      = extruntime.NewToken[contracts.ConversationEventPublishFunc]("mod.svc.conversation_event_pub", "v2")
	CapChannelConversationSink   = extruntime.NewToken[contracts.ChannelConversationSink]("mod.svc.channel_conversation_sink", "v2")
)

// Manifest returns the authoritative v1 extension manifest for mod-conversations.
func Manifest() extsdk.Manifest {
	return extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Conversations & Agent Runs",
			"zh-CN": "统一会话与智能体运行",
		},
		Description: map[string]string{
			"en":    "Unified conversations, append-only message timeline, SSE live hub, memory-admitted Pi/ACP/remote agent runners, and <=3s Kill Switch.",
			"zh-CN": "统一会话、追加式消息时间线、SSE 实时推送、内存准入的 Pi/ACP/远程算力智能体运行与 3 秒急停。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventCoreAuthUserRevoked,
			},
			Emits: []string{
				extsdk.EventConvMessageCreated,
				extsdk.EventAgentRunFinished,
			},
		},
	}
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-conversations.
func ManifestV2() extsdk.ManifestV2 {
	m := Manifest()
	v2 := *extsdk.FromManifestV1(&m)
	v2.Provides = append(v2.Provides, "cap.conversations")
	return v2
}

// PluginConfig configures the vertical mod-conversations Cordis plugin.
type PluginConfig struct {
	Pool           *pgxpool.Pool
	Service        *Service
	Hub            *Hub
	RunnerRegistry *agent.RunnerRegistry
	MountExtra     func(s *extruntime.Scope, svc *Service, runnerReg *agent.RunnerRegistry) error
}

// Plugin is the first-party Cordis plugin for mod-conversations.
// On activation (Apply), it publishes its typed capabilities and subscribes to
// `core.auth.user_revoked` on the Cordis EventBus so auth revocation cascades
// decouple completely from the bootstrap composition root.
type Plugin struct {
	cfg      PluginConfig
	manifest extsdk.ManifestV2
}

var _ extruntime.Plugin = (*Plugin)(nil)

// NewPlugin constructs the mod-conversations Cordis plugin.
func NewPlugin(cfg PluginConfig) *Plugin {
	return &Plugin{
		cfg:      cfg,
		manifest: ManifestV2(),
	}
}

// Manifest returns the authoritative Cordis v2 manifest for mod-conversations.
func (p *Plugin) Manifest() extsdk.ManifestV2 { return p.manifest }

// Apply activates mod-conversations inside its Cordis plugin Scope.
func (p *Plugin) Apply(s *extruntime.Scope) error {
	if p.cfg.Service != nil {
		svc := p.cfg.Service
		extruntime.Provide(s, CapService, svc)
		extruntime.Provide(s, CapConversationReadStore, contracts.ConversationReadStore(svc))
		extruntime.Provide(s, CapChannelConversationSink, NewChannelConversationSink(svc))
		SubscribeAuthRevoked(s, svc)
	}
	if p.cfg.Hub != nil {
		hub := p.cfg.Hub
		extruntime.Provide(s, CapHub, hub)
		extruntime.Provide(s, CapConversationEventPub, contracts.ConversationEventPublishFunc(func(convID, eventType string, payload any) {
			hub.Publish(convID, eventType, payload)
		}))
	}
	if p.cfg.RunnerRegistry != nil {
		extruntime.Provide(s, CapRunnerRegistry, p.cfg.RunnerRegistry)
		extruntime.Provide(s, CapRuntimeLister, drivers.RuntimeLister(p.cfg.RunnerRegistry))
	}
	if p.cfg.Pool != nil {
		extruntime.Provide(s, CapConversationRoomBridge, contracts.ConversationRoomBridge(NewPGRoomBridge(p.cfg.Pool)))
		extruntime.Provide(s, CapProjectConversationBridge, contracts.ProjectConversationBridge(NewPGProjectConversationBridge(p.cfg.Pool)))
	}
	if p.cfg.MountExtra != nil {
		if err := p.cfg.MountExtra(s, p.cfg.Service, p.cfg.RunnerRegistry); err != nil {
			return err
		}
	}
	return nil
}

// SubscribeAuthRevoked binds a Cordis EventBus listener for `core.auth.user_revoked`
// that immediately disconnects all active conversation SSE streams for the revoked user.
// The subscription is automatically disposed when s disposes.
func SubscribeAuthRevoked(s *extruntime.Scope, svc *Service) extsdk.Disposer {
	if s == nil || s.Container() == nil || svc == nil {
		return func() {}
	}
	disp := s.Container().RootScope().OnEvent(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, evt *extsdk.DomainEvent) error {
		if evt == nil || len(evt.Data) == 0 {
			return nil
		}
		var payload extsdk.AuthUserRevokedPayload
		if err := json.Unmarshal(evt.Data, &payload); err != nil {
			return nil
		}
		if uid := strings.TrimSpace(payload.UserID); uid != "" {
			svc.BroadcastAuthRevoked(uid)
		}
		return nil
	})
	s.Defer(func(context.Context) error {
		disp()
		return nil
	})
	return disp
}

type channelConvSinkAdapter struct {
	svc *Service
}

// NewChannelConversationSink adapts *Service into contracts.ChannelConversationSink so
// bootstrap/slices_foundation.go's channel inbound adapter has zero dependency on modules/conversations.
func NewChannelConversationSink(svc *Service) contracts.ChannelConversationSink {
	if svc == nil {
		return nil
	}
	return &channelConvSinkAdapter{svc: svc}
}

func (a *channelConvSinkAdapter) RecordChannelInbound(ctx context.Context, in contracts.ChannelInboundConversationInput) (contracts.ChannelInboundConversationResult, error) {
	title := strings.TrimSpace(in.SenderName)
	if title == "" {
		title = strings.TrimSpace(in.ExternalThreadKey)
	}
	if title == "" {
		title = "Channel Thread"
	}
	conv, err := a.svc.EnsureExternalThreadConversation(ctx, CreateConversationInput{
		OrgID:             in.OrgID,
		SpaceSlug:         in.SpaceSlug,
		Origin:            OriginChannel,
		SourceDriver:      in.SourceDriver,
		ChannelID:         in.ChannelID,
		ExternalThreadKey: in.ExternalThreadKey,
		ContactKey:        in.SenderHandle,
		Title:             title,
		Kind:              KindChannel,
		Mode:              ModeDirect,
	})
	if err != nil {
		return contracts.ChannelInboundConversationResult{}, err
	}
	res := contracts.ChannelInboundConversationResult{ConversationID: conv.ID}
	if strings.TrimSpace(in.ContentMarkdown) != "" {
		actorOrgID := strings.TrimSpace(in.OrgID)
		if actorOrgID == "" {
			actorOrgID = conv.OrgID
		}
		sendRes, sendErr := a.svc.SendUserMessage(ctx, Actor{
			OrgID:             actorOrgID,
			DisplayName:       in.SenderName,
			ExternalMessageID: in.ExternalMessageID,
		}, conv.ID, in.ContentMarkdown, RunModeExecute)
		if sendErr != nil {
			return res, sendErr
		}
		res.MessageSeq = sendRes.UserMessage.Seq
		res.Deduplicated = sendRes.UserMessage.Deduplicated
	}
	return res, nil
}
