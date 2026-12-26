package channels

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// BroadcastApprovalCard fans out an AbstractCardIR concurrently across all currently connected
// Mode A Reverse WS channel plugins, automatically applying 3-tier degradation according to each
// target channel's CardCapability.
func (s *Service) BroadcastApprovalCard(ctx context.Context, card *extsdk.AbstractCardIR) ([]BroadcastResult, error) {
	if card == nil {
		return nil, imcard.ErrNilCard
	}
	if err := card.Validate(); err != nil {
		return nil, err
	}
	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return nil, pauseErr
	}

	s.mu.Lock()
	s.sweepSeenNoticesLocked(s.now(), s.maxSeenNotices)
	s.mu.Unlock()

	type target struct {
		slug       string
		resultSlug string
		channelID  string
		threadKey  string
		cap        imcard.CardCapability
	}

	s.mu.RLock()
	defaultThreadsSnap := make(map[string]string, len(s.defaultThreads))
	for k, v := range s.defaultThreads {
		defaultThreadsSnap[k] = v
	}
	s.mu.RUnlock()

	connectedSlugs := s.hub.ConnectedSlugs()
	targets := make([]target, 0, len(connectedSlugs))
	dedicatedAdapters := make(map[string]bool, len(connectedSlugs))
	for _, slug := range connectedSlugs {
		info, ok := s.hub.PluginInfo(slug)
		if !ok || len(info.Adapters) <= 1 {
			dedicatedAdapters[imcard.NormalizeAdapterRouteKey(slug)] = true
			if ok && len(info.Adapters) == 1 {
				dedicatedAdapters[imcard.NormalizeAdapterRouteKey(info.Adapters[0])] = true
			}
		}
	}

	for _, slug := range connectedSlugs {
		info, hasInfo := s.hub.PluginInfo(slug)
		if hasInfo && len(info.Adapters) > 1 {
			for _, adp := range info.Adapters {
				norm := imcard.NormalizeAdapterRouteKey(adp)
				if dedicatedAdapters[norm] {
					continue
				}
				adpCap, ok := s.hub.PluginCapability(adp)
				if !ok {
					adpCap = info.CardCap
				}
				adpCap = s.enrichCapability(adpCap)
				adpSlug := "channel-" + norm
				targets = append(targets, target{
					slug:       slug,
					resultSlug: adpSlug,
					channelID:  adp,
					threadKey:  firstNonEmpty(defaultThreadsSnap[adpSlug], defaultThreadsSnap[norm], defaultThreadsSnap[adp], defaultThreadsSnap[slug]),
					cap:        adpCap,
				})
			}
			continue
		}
		cap, _ := s.hub.PluginCapability(slug)
		cap = s.enrichCapability(cap)
		targets = append(targets, target{
			slug:       slug,
			resultSlug: slug,
			channelID:  slug,
			threadKey:  defaultThreadsSnap[slug],
			cap:        cap,
		})
	}

	if len(targets) == 0 {
		return nil, nil
	}

	shortID := extractShortIDFromCard(card)
	results := make([]BroadcastResult, len(targets))
	var wg sync.WaitGroup

	for i, tgt := range targets {
		wg.Add(1)
		go func(idx int, t target) {
			defer wg.Done()
			defer func() {
				if r := recover(); r != nil {
					results[idx] = BroadcastResult{
						Slug:      t.resultSlug,
						Transport: TransportReverseWS,
						Tier:      t.cap.ResolveTier(),
						OK:        false,
						Error:     fmt.Sprintf("panic: %v", r),
					}
				}
			}()

			rendered, err := imcard.RenderCard(card, t.cap)
			if err != nil {
				results[idx] = BroadcastResult{
					Slug:      t.resultSlug,
					Transport: TransportReverseWS,
					Tier:      t.cap.ResolveTier(),
					OK:        false,
					Error:     err.Error(),
				}
				return
			}

			dlvID := uuid.NewString()
			outRes, err := s.hub.SendOutbound(ctx, t.slug, bridge.ChannelOutboundParams{
				DeliveryID: dlvID,
				ChannelID:  t.channelID,
				Target:     t.threadKey,
				Text:       rendered.Text,
				Card:       card,
			})
			if err != nil {
				results[idx] = BroadcastResult{
					Slug:      t.resultSlug,
					Transport: TransportReverseWS,
					Tier:      rendered.Tier,
					OK:        false,
					Error:     err.Error(),
				}
				return
			}
			extMsgID := firstNonEmpty(outRes.ExternalMessageID, dlvID)
			s.recordCardDelivery(shortID, CardDeliveryRef{
				Slug:          t.slug,
				ChannelID:     t.channelID,
				ThreadKey:     t.threadKey,
				ExternalMsgID: extMsgID,
			})
			results[idx] = BroadcastResult{
				Slug:          t.resultSlug,
				Transport:     TransportReverseWS,
				Tier:          rendered.Tier,
				ExternalMsgID: extMsgID,
				OK:            true,
			}
		}(i, tgt)
	}

	wg.Wait()
	sort.Slice(results, func(i, j int) bool {
		if results[i].Slug == results[j].Slug {
			return results[i].Transport < results[j].Transport
		}
		return results[i].Slug < results[j].Slug
	})
	return results, nil
}

// SendCardToChannel delivers an AbstractCardIR to one specific configured channel identified by slug.
// It dispatches via live Mode A Reverse WS plugins first, then falls back to Mode B HMAC HTTP Webhooks.
func (s *Service) SendCardToChannel(ctx context.Context, orgID, channelSlug, threadKey string, card *extsdk.AbstractCardIR) (BroadcastResult, error) {
	if card == nil {
		return BroadcastResult{}, imcard.ErrNilCard
	}
	if err := card.Validate(); err != nil {
		return BroadcastResult{}, err
	}

	slug := strings.ToLower(strings.TrimSpace(channelSlug))
	if slug == "" {
		return BroadcastResult{}, fmt.Errorf("%w: channel slug is required", ErrInvalidInput)
	}
	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return BroadcastResult{Slug: slug, OK: false, Error: pauseErr.Error()}, pauseErr
	}
	threadKey = strings.TrimSpace(threadKey)
	shortID := extractShortIDFromCard(card)

	s.mu.RLock()
	defaultThread := s.defaultThreads[slug]
	s.mu.RUnlock()

	// 1. Live Mode A Reverse WebSocket plugin.
	if s.hub != nil && s.hub.IsConnected(slug) {
		cap, _ := s.hub.PluginCapability(slug)
		cap = s.enrichCapability(cap)
		rendered, err := imcard.RenderCard(card, cap)
		if err != nil {
			return BroadcastResult{Slug: slug, Transport: TransportReverseWS, Tier: cap.ResolveTier(), OK: false, Error: err.Error()}, nil
		}
		effThread := firstNonEmpty(threadKey, defaultThread)
		dlvID := uuid.NewString()
		outRes, err := s.hub.SendOutbound(ctx, slug, bridge.ChannelOutboundParams{
			DeliveryID: dlvID,
			ChannelID:  slug,
			Target:     effThread,
			Text:       rendered.Text,
			Card:       card,
		})
		if err != nil {
			return BroadcastResult{Slug: slug, Transport: TransportReverseWS, Tier: rendered.Tier, OK: false, Error: err.Error()}, nil
		}
		extMsgID := firstNonEmpty(outRes.ExternalMessageID, dlvID)
		s.recordCardDelivery(shortID, CardDeliveryRef{
			Slug:          slug,
			ChannelID:     slug,
			ThreadKey:     effThread,
			ExternalMsgID: extMsgID,
		})
		return BroadcastResult{
			Slug:          slug,
			Transport:     TransportReverseWS,
			Tier:          rendered.Tier,
			ExternalMsgID: extMsgID,
			OK:            true,
		}, nil
	}

	// 2. Stored DB channel fallback (Mode B HTTP Webhook).
	if s.store == nil {
		return BroadcastResult{
			Slug:      slug,
			Transport: TransportReverseWS,
			OK:        false,
			Error:     fmt.Sprintf("channel %q is not connected", slug),
		}, nil
	}

	var (
		sec ChannelSecrets
		err error
	)
	if trimmedOrg := strings.TrimSpace(orgID); trimmedOrg != "" {
		ch, gErr := s.store.GetBySlug(ctx, trimmedOrg, slug)
		if gErr != nil {
			return BroadcastResult{Slug: slug, OK: false, Error: fmt.Sprintf("channel %q not found", slug)}, nil
		}
		sec, err = s.store.GetSecrets(ctx, trimmedOrg, ch.ID)
	} else {
		sec, err = s.store.GetSecretsBySlug(ctx, slug)
	}
	if err != nil {
		return BroadcastResult{Slug: slug, OK: false, Error: fmt.Sprintf("channel %q not found", slug)}, nil
	}

	ch := sec.Channel
	if !ch.Enabled {
		return BroadcastResult{Slug: ch.Slug, Transport: ch.Transport, OK: false, Error: "channel is disabled"}, nil
	}

	switch ch.Transport {
	case TransportReverseWS:
		return BroadcastResult{
			Slug:      ch.Slug,
			Transport: TransportReverseWS,
			OK:        false,
			Error:     fmt.Sprintf("reverse_ws sidecar for %q is offline", ch.Slug),
		}, nil

	case TransportWebhook:
		endpoint := strings.TrimSpace(ch.PluginEndpointURL)
		if endpoint == "" {
			return BroadcastResult{
				Slug:      ch.Slug,
				Transport: TransportWebhook,
				OK:        false,
				Error:     "webhook channel has no plugin_endpoint_url configured",
			}, nil
		}
		cap := s.enrichCapability(imcard.CardCapability{
			Tier:             imcard.TierPlaintextCommand,
			MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
		})
		rendered, rErr := imcard.RenderCard(card, cap)
		if rErr != nil {
			return BroadcastResult{Slug: ch.Slug, Transport: TransportWebhook, Tier: cap.ResolveTier(), OK: false, Error: rErr.Error()}, nil
		}
		bodyBytes, _ := json.Marshal(map[string]any{
			"type":       EventTypeSendCard,
			"slug":       ch.Slug,
			"thread_key": firstNonEmpty(threadKey, defaultThread),
			"card":       card,
			"rendered":   rendered,
		})
		policy := s.currentOutboundPolicy()
		if _, vErr := policy.ValidateURL(endpoint); vErr != nil {
			return BroadcastResult{Slug: ch.Slug, Transport: TransportWebhook, Tier: rendered.Tier, OK: false, Error: vErr.Error()}, nil
		}
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
		if reqErr != nil {
			return BroadcastResult{Slug: ch.Slug, Transport: TransportWebhook, Tier: rendered.Tier, OK: false, Error: reqErr.Error()}, nil
		}
		req.Header.Set("Content-Type", "application/json")
		if sec.WebhookSecret != "" {
			ts := fmt.Sprintf("%d", time.Now().UTC().Unix())
			sig := imcard.SignWebhook(sec.WebhookSecret, ts, bodyBytes)
			req.Header.Set(imcard.HeaderTimestamp, ts)
			req.Header.Set(imcard.HeaderSignature, sig)
			req.Header.Set(imcard.HeaderDeliveryID, uuid.NewString())
		}
		httpClient := netsec.NewSafeHTTPClient(policy, 10*time.Second)
		resp, doErr := httpClient.Do(req)
		if doErr != nil {
			return BroadcastResult{Slug: ch.Slug, Transport: TransportWebhook, Tier: rendered.Tier, OK: false, Error: doErr.Error()}, nil
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return BroadcastResult{
				Slug:      ch.Slug,
				Transport: TransportWebhook,
				Tier:      rendered.Tier,
				OK:        false,
				Error:     fmt.Sprintf("webhook returned HTTP %d", resp.StatusCode),
			}, nil
		}
		return BroadcastResult{
			Slug:      ch.Slug,
			Transport: TransportWebhook,
			Tier:      rendered.Tier,
			OK:        true,
		}, nil

	default:
		return BroadcastResult{
			Slug:      ch.Slug,
			Transport: ch.Transport,
			OK:        false,
			Error:     fmt.Sprintf("in-process builtin driver %q has moved to external fdbase/plugins/channel-* (connect via reverse_ws or webhook)", ch.Driver),
		}, nil
	}
}

func (s *Service) pushTerminalCardUpdate(ctx context.Context, originSlug, originChannelHint, shortID, threadKey, externalMsgID string, card *extsdk.AbstractCardIR) {
	if card == nil {
		return
	}

	refs := s.consumeCardDeliveries(ctx, shortID)
	seenOrigin := false
	for _, ref := range refs {
		if ref.Slug == originSlug && (originChannelHint == "" || ref.ChannelID == "" ||
			imcard.NormalizeAdapterRouteKey(ref.ChannelID) == imcard.NormalizeAdapterRouteKey(originChannelHint)) {
			seenOrigin = true
		}
		s.sendSingleCardUpdate(ctx, ref, card)
	}
	// Always ensure the originating plugin receives update_card even if the card was sent before tracking.
	if !seenOrigin && originSlug != "" {
		s.sendSingleCardUpdate(ctx, CardDeliveryRef{
			Slug:          originSlug,
			ChannelID:     firstNonEmpty(originChannelHint, originSlug),
			ThreadKey:     threadKey,
			ExternalMsgID: externalMsgID,
		}, card)
	}

	// Fan out terminal card updates to peer replicas over platform/ha ControlBus (best-effort).
	s.mu.RLock()
	haBus := s.haBus
	s.mu.RUnlock()
	if haBus != nil && strings.TrimSpace(shortID) != "" {
		if raw, err := json.Marshal(haCardUpdatePayload{
			ShortID: strings.TrimSpace(shortID),
			Card:    card,
		}); err == nil {
			pubCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			_ = haBus.Publish(pubCtx, ha.ControlSignal{
				Type:       EventChannelCardUpdated,
				ApprovalID: strings.TrimSpace(shortID),
				Data:       raw,
			})
			cancel()
		}
	}
}

func (s *Service) sendSingleCardUpdate(ctx context.Context, ref CardDeliveryRef, card *extsdk.AbstractCardIR) {
	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return
	}
	if !s.hub.IsConnected(ref.Slug) {
		return
	}
	capSlug := firstNonEmpty(ref.ChannelID, ref.Slug)
	cap, ok := s.hub.PluginCapability(capSlug)
	if !ok {
		cap, _ = s.hub.PluginCapability(ref.Slug)
	}
	cap = s.enrichCapability(cap)
	rendered, _ := imcard.RenderCard(card, cap)
	text := card.Title
	if rendered != nil && strings.TrimSpace(rendered.Text) != "" {
		text = rendered.Text
	}
	_, _ = s.hub.SendOutbound(ctx, ref.Slug, bridge.ChannelOutboundParams{
		DeliveryID: uuid.NewString(),
		ChannelID:  firstNonEmpty(ref.ChannelID, ref.Slug),
		Target:     ref.ThreadKey,
		Text:       text,
		Card:       card,
		ReplyTo:    ref.ExternalMsgID,
	})
}

func (s *Service) enrichCapability(cap imcard.CardCapability) imcard.CardCapability {
	if cap.PWABaseURL == "" && s.publicBaseURL != "" {
		cap.PWABaseURL = s.publicBaseURL
	}
	if cap.LinkSigner == nil && s.pwaSignSecret != "" {
		secret := s.pwaSignSecret
		cap.LinkSigner = func(shortID, rawURL string) string {
			return imcard.SignPWALink(secret, rawURL, shortID, time.Now().UTC(), 24*time.Hour)
		}
	}
	return cap
}

func (s *Service) recordCardDelivery(shortID string, ref CardDeliveryRef) {
	if shortID == "" {
		return
	}
	now := s.now()
	ttl := s.cardDeliveryTTL
	if ttl <= 0 {
		ttl = defaultCardDeliveryTTL
	}
	maxCap := s.maxCardDeliveries
	if maxCap <= 0 {
		maxCap = defaultMaxCardDeliveries
	}

	s.mu.Lock()
	if _, exists := s.cardDeliveries[shortID]; !exists && len(s.cardDeliveries) >= maxCap {
		s.sweepCardDeliveriesLocked(now, maxCap-1)
	}
	entry := s.cardDeliveries[shortID]
	if !entry.expiresAt.IsZero() && !now.Before(entry.expiresAt) {
		entry.refs = nil
	}
	entry.refs = append(entry.refs, ref)
	entry.updatedAt = now
	entry.expiresAt = now.Add(ttl)
	s.cardDeliveries[shortID] = entry
	sharedStore := s.cardDeliveryStore
	s.mu.Unlock()

	if sharedStore != nil {
		storeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = sharedStore.RecordCardDelivery(storeCtx, shortID, ref, ttl)
		cancel()
	}
}

func (s *Service) consumeLocalCardDeliveries(shortID string) []CardDeliveryRef {
	if shortID == "" {
		return nil
	}
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.cardDeliveries[shortID]
	if !ok {
		return nil
	}
	delete(s.cardDeliveries, shortID)
	if !entry.expiresAt.IsZero() && !now.Before(entry.expiresAt) {
		return nil
	}
	return append([]CardDeliveryRef(nil), entry.refs...)
}

func (s *Service) consumeCardDeliveries(ctx context.Context, shortID string) []CardDeliveryRef {
	if shortID == "" {
		return nil
	}
	localRefs := s.consumeLocalCardDeliveries(shortID)

	s.mu.RLock()
	sharedStore := s.cardDeliveryStore
	s.mu.RUnlock()
	if sharedStore == nil {
		return localRefs
	}

	storeRefs, err := sharedStore.ConsumeCardDeliveries(ctx, shortID)
	if err != nil || len(storeRefs) == 0 {
		return localRefs
	}

	merged := make([]CardDeliveryRef, 0, len(localRefs)+len(storeRefs))
	seen := make(map[CardDeliveryRef]struct{}, len(localRefs)+len(storeRefs))
	for _, r := range localRefs {
		if _, dup := seen[r]; !dup {
			seen[r] = struct{}{}
			merged = append(merged, r)
		}
	}
	for _, r := range storeRefs {
		if _, dup := seen[r]; !dup {
			seen[r] = struct{}{}
			merged = append(merged, r)
		}
	}
	return merged
}

func (s *Service) sweepSeenDeliveriesLocked(now time.Time, maxLen int) int {
	evicted := 0
	for k, exp := range s.seenDeliveries {
		if !now.Before(exp) {
			delete(s.seenDeliveries, k)
			evicted++
		}
	}
	if maxLen < 0 {
		maxLen = 0
	}
	if len(s.seenDeliveries) <= maxLen {
		return evicted
	}
	type item struct {
		key string
		exp time.Time
	}
	items := make([]item, 0, len(s.seenDeliveries))
	for k, exp := range s.seenDeliveries {
		items = append(items, item{key: k, exp: exp})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].exp.Equal(items[j].exp) {
			return items[i].key < items[j].key
		}
		return items[i].exp.Before(items[j].exp)
	})
	toEvict := len(items) - maxLen
	for i := 0; i < toEvict; i++ {
		delete(s.seenDeliveries, items[i].key)
		evicted++
	}
	return evicted
}

func (s *Service) sweepCardDeliveriesLocked(now time.Time, maxLen int) int {
	evicted := 0
	for k, entry := range s.cardDeliveries {
		if !entry.expiresAt.IsZero() && !now.Before(entry.expiresAt) {
			delete(s.cardDeliveries, k)
			evicted++
		}
	}
	if maxLen < 0 {
		maxLen = 0
	}
	if len(s.cardDeliveries) <= maxLen {
		return evicted
	}
	type item struct {
		key       string
		updatedAt time.Time
	}
	items := make([]item, 0, len(s.cardDeliveries))
	for k, entry := range s.cardDeliveries {
		items = append(items, item{key: k, updatedAt: entry.updatedAt})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].updatedAt.Equal(items[j].updatedAt) {
			return items[i].key < items[j].key
		}
		return items[i].updatedAt.Before(items[j].updatedAt)
	})
	toEvict := len(items) - maxLen
	for i := 0; i < toEvict; i++ {
		delete(s.cardDeliveries, items[i].key)
		evicted++
	}
	return evicted
}

func (s *Service) sweepSeenNoticesLocked(now time.Time, maxLen int) int {
	ttl := s.seenNoticeTTL
	if ttl <= 0 {
		ttl = defaultSeenNoticeTTL
	}
	evicted := 0
	for k, recordedAt := range s.seenNotices {
		if !recordedAt.IsZero() && now.Sub(recordedAt) >= ttl {
			delete(s.seenNotices, k)
			evicted++
		}
	}
	if maxLen < 0 {
		maxLen = 0
	}
	if len(s.seenNotices) <= maxLen {
		return evicted
	}
	type item struct {
		key        string
		recordedAt time.Time
	}
	items := make([]item, 0, len(s.seenNotices))
	for k, recordedAt := range s.seenNotices {
		items = append(items, item{key: k, recordedAt: recordedAt})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].recordedAt.Equal(items[j].recordedAt) {
			return items[i].key < items[j].key
		}
		return items[i].recordedAt.Before(items[j].recordedAt)
	})
	toEvict := len(items) - maxLen
	for i := 0; i < toEvict; i++ {
		delete(s.seenNotices, items[i].key)
		evicted++
	}
	return evicted
}

func buildTerminalCard(shortID, cardID string, res ApprovalDecisionResult) *extsdk.AbstractCardIR {
	if res.UpdatedCard != nil {
		return res.UpdatedCard
	}
	if strings.TrimSpace(cardID) == "" {
		cardID = "apv_" + shortID
	}
	statusLabel := strings.ToUpper(res.Status)
	summary := fmt.Sprintf("Approval %s has been %s.", firstNonEmpty(res.ApprovalID, shortID), res.Status)
	fields := map[string]string{
		"approval_id": firstNonEmpty(res.ApprovalID, shortID),
		"status":      res.Status,
	}
	if res.DecidedBy != "" {
		fields["decided_by"] = res.DecidedBy
	}
	if res.DecisionNote != "" {
		fields["note"] = res.DecisionNote
	}
	return &extsdk.AbstractCardIR{
		CardID:  cardID,
		Title:   fmt.Sprintf("[%s] Approval Completed / 审批已完成", statusLabel),
		Summary: summary,
		Sections: []extsdk.CardSection{
			{
				Heading: "Outcome / 审批结果",
				Fields:  fields,
			},
		},
		Actions:      nil, // terminal state removes interactive buttons
		FallbackText: summary,
	}
}

func extractShortIDFromCard(card *extsdk.AbstractCardIR) string {
	for _, act := range card.Actions {
		if _, id, ok := parseActionCallbackToken(act.CallbackToken); ok {
			return id
		}
	}
	return strings.TrimPrefix(strings.TrimSpace(card.CardID), "apv_")
}
