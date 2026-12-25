package channels

import (
	"context"
	"encoding/json"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type cardPosterAdapter struct {
	svc *Service
}

// NewCardPosterAdapter wraps channels.Service into the Layer 2 contracts.IMChannelCardPoster SPI
// so consumers such as compose/workflowexec never import internal/modules/channels directly.
func NewCardPosterAdapter(svc *Service) contracts.IMChannelCardPoster {
	if svc == nil {
		return nil
	}
	return &cardPosterAdapter{svc: svc}
}

func toExternalChannelResult(r BroadcastResult) contracts.ExternalChannelDeliveryResult {
	return contracts.ExternalChannelDeliveryResult{
		Slug:          r.Slug,
		Transport:     r.Transport,
		Tier:          string(r.Tier),
		ExternalMsgID: r.ExternalMsgID,
		OK:            r.OK,
		Error:         r.Error,
	}
}

func (a *cardPosterAdapter) SendCardToChannel(
	ctx context.Context,
	orgID, channelSlug, threadKey string,
	card *extsdk.AbstractCardIR,
) (contracts.ExternalChannelDeliveryResult, error) {
	res, err := a.svc.SendCardToChannel(ctx, orgID, channelSlug, threadKey, card)
	return toExternalChannelResult(res), err
}

func (a *cardPosterAdapter) BroadcastApprovalCard(
	ctx context.Context,
	card *extsdk.AbstractCardIR,
) ([]contracts.ExternalChannelDeliveryResult, error) {
	results, err := a.svc.BroadcastApprovalCard(ctx, card)
	out := make([]contracts.ExternalChannelDeliveryResult, 0, len(results))
	for _, r := range results {
		out = append(out, toExternalChannelResult(r))
	}
	return out, err
}

// BindCloudEventSubscriptions subscribes the active channels Slice Scope to standard CloudEvents
// (`system.update.notice` and `approval.card.requested`) with strict LIFO unsubscription on
// Scope disposal. When the Cordis Container EventBus is bridged to driverBus, subscriptions are
// attached solely to Cordis so bridged events are delivered exactly once with zero duplicates.
func BindCloudEventSubscriptions(s *extruntime.Scope, driverBus drivers.EventBus, svc *Service) {
	if s == nil || svc == nil {
		return
	}

	handleUpdateNotice := func(ctx context.Context, raw json.RawMessage) {
		var ev contracts.SystemUpdateNoticeEvent
		if len(raw) == 0 || json.Unmarshal(raw, &ev) != nil {
			return
		}
		_, _, _ = svc.BroadcastSystemNoticeCard(ctx, SystemNotice{
			NoticeKey:      ev.NoticeKey,
			Kind:           ev.Kind,
			Severity:       ev.Severity,
			Title:          ev.Title,
			Summary:        ev.Summary,
			CurrentVersion: ev.CurrentVersion,
			TargetVersion:  ev.TargetVersion,
			DeployMode:     ev.DeployMode,
			MigrationRisk:  ev.MigrationRisk,
			Highlights:     ev.Highlights,
			CVEIDs:         ev.CVEIDs,
			ActionURL:      ev.ActionURL,
			Force:          ev.Force,
		})
	}

	handleApprovalCard := func(ctx context.Context, raw json.RawMessage) {
		var ev contracts.ApprovalCardRequestedEvent
		if len(raw) == 0 || json.Unmarshal(raw, &ev) != nil || ev.Card == nil {
			return
		}
		_, _ = svc.BroadcastApprovalCard(ctx, ev.Card)
	}

	c := s.Container()
	bridged := false
	if c != nil {
		bridged = driverBus != nil && c.Events().IsBridgedTo(driverBus)
		// system.update.notice is non-reserved and declared in channels.ManifestV2().
		s.OnEvent(contracts.EventSystemUpdateNotice, func(ctx context.Context, evt *extsdk.DomainEvent) error {
			if evt != nil {
				handleUpdateNotice(ctx, evt.Data)
			}
			return nil
		})
		// approval.card.requested uses the host-reserved "approval.*" namespace, so bind via
		// RootScope with a strict LIFO Defer tied to this plugin Scope's lifetime.
		if disp, err := c.RootScope().OnEventE(contracts.EventApprovalCardRequested, func(ctx context.Context, evt *extsdk.DomainEvent) error {
			if evt != nil {
				handleApprovalCard(ctx, evt.Data)
			}
			return nil
		}); err == nil && disp != nil {
			s.Defer(func(context.Context) error { disp(); return nil })
		}
	}

	if driverBus != nil && !bridged {
		if sub, err := driverBus.Subscribe(contracts.EventSystemUpdateNotice, func(ctx context.Context, evt drivers.Event) {
			handleUpdateNotice(ctx, evt.Data)
		}); err == nil && sub != nil {
			s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
		}
		if sub, err := driverBus.Subscribe(contracts.EventApprovalCardRequested, func(ctx context.Context, evt drivers.Event) {
			handleApprovalCard(ctx, evt.Data)
		}); err == nil && sub != nil {
			s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
		}
	}
}
