package channels

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	// MaxInboundAttachmentBytes caps a single base64-encoded inbound IM attachment (25 MiB)
	// using streaming io.LimitReader decoding to prevent OOM amplification.
	MaxInboundAttachmentBytes int64 = 25 << 20
	// MaxInboundTotalAttachmentsBytes caps total decoded attachment bytes per inbound event (50 MiB).
	MaxInboundTotalAttachmentsBytes int64 = 50 << 20
)

type verifiedInboundChannelCtxKey struct{}

// WithVerifiedChannel binds a cryptographically authenticated Channel (OrgID + ChannelID)
// onto ctx so multi-tenant inbound routing never crosses tenant boundaries on identical slugs.
func WithVerifiedChannel(ctx context.Context, ch Channel) context.Context {
	return context.WithValue(ctx, verifiedInboundChannelCtxKey{}, ch)
}

func verifiedChannelFromContext(ctx context.Context) (Channel, bool) {
	if ctx == nil {
		return Channel{}, false
	}
	ch, ok := ctx.Value(verifiedInboundChannelCtxKey{}).(Channel)
	return ch, ok && ch.ID != "" && ch.OrgID != ""
}

// AcceptPluginWS authenticates a Mode A Reverse WebSocket plugin connection against the stored
// channel webhook_secret (disambiguating identical slugs across tenants cryptographically or via
// X-FDBase-Org-ID / org_id) and delegates to ReverseWSHub.AcceptPlugin.
func (s *Service) AcceptPluginWS(w http.ResponseWriter, r *http.Request, slug string) error {
	authVerifier := func(ctx context.Context, pluginSlug string, req *http.Request) error {
		if s.store == nil {
			return nil
		}
		reqOrgID := ""
		if req != nil {
			reqOrgID = strings.TrimSpace(firstNonEmpty(req.Header.Get("X-FDBase-Org-ID"), req.URL.Query().Get("org_id")))
		}
		candidates, err := s.store.ListSecretsBySlug(ctx, reqOrgID, pluginSlug)
		if err != nil {
			return err
		}
		enabled := make([]ChannelSecrets, 0, len(candidates))
		for _, c := range candidates {
			if c.Channel.Enabled {
				enabled = append(enabled, c)
			}
		}
		if len(enabled) == 0 {
			return errors.New("channel is disabled")
		}

		token := extractBearerOrPluginToken(req)
		matched := make([]ChannelSecrets, 0, 1)
		for _, c := range enabled {
			sec := strings.TrimSpace(c.WebhookSecret)
			if sec == "" {
				// Unauthenticated Reverse WS is only allowed when strictly 1 tenant owns this slug.
				if len(enabled) == 1 && token == "" {
					matched = append(matched, c)
				}
				continue
			}
			if token != "" && subtle.ConstantTimeCompare([]byte(token), []byte(sec)) == 1 {
				matched = append(matched, c)
			}
		}
		if len(matched) == 0 {
			if token == "" {
				return errors.New("missing plugin bearer token")
			}
			return errors.New("invalid plugin bearer token")
		}
		if len(matched) > 1 {
			return errors.New("ambiguous multi-tenant plugin channel slug: provide X-FDBase-Org-ID or distinct webhook_secret")
		}
		s.mu.Lock()
		s.wsBoundChannels[strings.ToLower(strings.TrimSpace(pluginSlug))] = matched[0].Channel
		s.mu.Unlock()
		return nil
	}
	return s.hub.AcceptPlugin(w, r, slug, authVerifier)
}

// VerifyAndHandleWebhook verifies a Mode B HMAC-signed HTTP webhook request (±300s replay window +
// constant-time sha256=<hex> + PG-persisted delivery_id dedupe), cryptographically resolving the exact
// tenant channel when multiple organizations register the same slug, and routes the decoded PluginEvent.
func (s *Service) VerifyAndHandleWebhook(ctx context.Context, slug, timestampHeader, sigHeader, deliveryID string, body []byte) (HandleEventAck, error) {
	return s.VerifyAndHandleWebhookForOrg(ctx, "", slug, timestampHeader, sigHeader, deliveryID, body)
}

// VerifyAndHandleWebhookForOrg is like VerifyAndHandleWebhook with an optional explicit orgID scope.
func (s *Service) VerifyAndHandleWebhookForOrg(ctx context.Context, orgID, slug, timestampHeader, sigHeader, deliveryID string, body []byte) (HandleEventAck, error) {
	if s.store == nil {
		return HandleEventAck{}, fmt.Errorf("%w: store is required to resolve webhook secret", ErrInvalidInput)
	}
	candidates, err := s.store.ListSecretsBySlug(ctx, orgID, slug)
	if err != nil {
		return HandleEventAck{}, err
	}
	enabled := make([]ChannelSecrets, 0, len(candidates))
	for _, c := range candidates {
		if c.Channel.Enabled {
			enabled = append(enabled, c)
		}
	}
	if len(enabled) == 0 {
		return HandleEventAck{}, fmt.Errorf("%w: channel %q is disabled", ErrInvalidInput, slug)
	}

	var (
		matched     []ChannelSecrets
		firstVerErr error
	)
	for _, c := range enabled {
		scopedDeliveryID := strings.TrimSpace(deliveryID)
		if scopedDeliveryID != "" {
			scopedDeliveryID = c.Channel.ID + ":" + scopedDeliveryID
		}
		if vErr := s.webhookVerifier.Verify(c.WebhookSecret, timestampHeader, sigHeader, scopedDeliveryID, body); vErr != nil {
			if firstVerErr == nil {
				firstVerErr = vErr
			}
			continue
		}
		matched = append(matched, c)
	}
	if len(matched) == 0 {
		return HandleEventAck{}, firstVerErr
	}
	if len(matched) > 1 {
		return HandleEventAck{}, fmt.Errorf("%w: ambiguous webhook signature across multiple tenant channels for slug %q", ErrInvalidInput, slug)
	}

	var ev PluginEvent
	if err := json.Unmarshal(body, &ev); err != nil {
		return HandleEventAck{}, fmt.Errorf("%w: invalid plugin event JSON: %v", ErrInvalidInput, err)
	}
	if ev.DeliveryID == "" {
		ev.DeliveryID = deliveryID
	}
	verifiedCtx := WithVerifiedChannel(ctx, matched[0].Channel)
	return s.HandlePluginEvent(verifiedCtx, slug, ev)
}

// HandlePluginEvent processes an inbound plugin/driver event with fast-path idempotency locking
// (< 500ms ACK SLA), routing:
//   - card_action -> ApprovalDecider.DecideByShortID + terminal update_card push
//   - inbound_message with "/批准 <id>" / "/驳回 <id>" -> ApprovalDecider.DecideByShortID + update_card
//   - inbound_message -> InboundSink.RecordInbound (Space VFS attachments + unified conversations)
func (s *Service) HandlePluginEvent(ctx context.Context, slug string, ev PluginEvent) (HandleEventAck, error) {
	ack, postAck, err := s.handlePluginEventInternal(ctx, slug, ev)
	if postAck != nil {
		postAck()
	}
	return ack, err
}

func (s *Service) handleReverseWSInbound(ctx context.Context, slug string, params bridge.ChannelInboundParams) (bridge.ChannelInboundResult, error) {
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

	channelHint := firstNonEmpty(params.ChannelID, rawMeta.Adapter, slug)
	ev := PluginEvent{
		DeliveryID:        strings.TrimSpace(rawMeta.DeliveryID),
		Type:              evType,
		ChannelHint:       channelHint,
		SourceDriver:      normalizeConversationSourceDriver(firstNonEmpty(rawMeta.Adapter, params.ChannelID), slug),
		SpaceSlug:         strings.TrimSpace(rawMeta.SpaceSlug),
		ExternalThreadKey: strings.TrimSpace(params.ExternalThreadID),
		ExternalMessageID: firstNonEmpty(rawMeta.ExternalMessageID, rawMeta.DeliveryID),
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

	if _, hasVerified := verifiedChannelFromContext(ctx); !hasVerified {
		s.mu.RLock()
		bound, ok := s.wsBoundChannels[strings.ToLower(strings.TrimSpace(slug))]
		s.mu.RUnlock()
		if ok && bound.ID != "" {
			ctx = WithVerifiedChannel(ctx, bound)
		}
	}
	ack, postAck, err := s.handleReverseWSInboundWithCtx(ctx, slug, ev)
	if err != nil {
		return bridge.ChannelInboundResult{}, err
	}
	return bridge.ChannelInboundResult{
		OK:             ack.OK,
		Status:         ack.Status,
		Message:        ack.Message,
		ConversationID: ack.ConversationID,
		MessageSeq:     ack.MessageSeq,
		ApprovalID:     ack.ApprovalID,
		Decision:       ack.Decision,
		AttachmentURIs: ack.AttachmentURIs,
		ProcessingMS:   ack.ProcessingMS,
		AfterRespond:   postAck,
	}, nil
}

func (s *Service) handleReverseWSInboundWithCtx(ctx context.Context, slug string, ev PluginEvent) (HandleEventAck, func(), error) {
	return s.handlePluginEventInternal(ctx, slug, ev)
}

func (s *Service) handlePluginEventInternal(ctx context.Context, slug string, ev PluginEvent) (HandleEventAck, func(), error) {
	started := s.now()
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return HandleEventAck{}, nil, fmt.Errorf("%w: channel slug is required", ErrInvalidInput)
	}

	verifiedCh, hasVerified := verifiedChannelFromContext(ctx)
	deliveryKey := ""
	trimmedDeliveryID := strings.TrimSpace(ev.DeliveryID)
	if trimmedDeliveryID != "" {
		scopePrefix := slug
		if hasVerified {
			scopePrefix = verifiedCh.ID
		}
		deliveryKey = scopePrefix + ":" + trimmedDeliveryID
		if !s.claimDelivery(deliveryKey, started) {
			return HandleEventAck{
				OK:           true,
				Status:       "duplicate",
				Message:      "event already processed",
				ProcessingMS: time.Since(started).Milliseconds(),
			}, nil, nil
		}
		if s.store != nil && hasVerified {
			claimedPG, pgErr := s.store.ClaimInboundDelivery(ctx, verifiedCh.ID, trimmedDeliveryID, started, s.idempotencyTTL)
			if pgErr != nil {
				s.releaseDelivery(deliveryKey)
				return HandleEventAck{}, nil, pgErr
			}
			if !claimedPG {
				return HandleEventAck{
					OK:           true,
					Status:       "duplicate",
					Message:      "event already processed",
					ProcessingMS: time.Since(started).Milliseconds(),
				}, nil, nil
			}
		}
	}

	releaseOnError := func() {
		if deliveryKey != "" {
			s.releaseDelivery(deliveryKey)
		}
		if s.store != nil && hasVerified && trimmedDeliveryID != "" {
			relCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			_ = s.store.ReleaseInboundDelivery(relCtx, verifiedCh.ID, trimmedDeliveryID)
			cancel()
		}
	}

	switch ev.Type {
	case EventTypeCardAction:
		decision, shortID, ok := parseActionCallbackToken(ev.CallbackToken)
		if !ok {
			releaseOnError()
			return HandleEventAck{}, nil, fmt.Errorf("%w: %q", ErrUnknownActionToken, ev.CallbackToken)
		}
		s.mu.RLock()
		decider := s.decider
		s.mu.RUnlock()
		if decider == nil {
			releaseOnError()
			return HandleEventAck{}, nil, ErrDeciderUnavailable
		}

		actor := firstNonEmpty(ev.SenderHandle, ev.SenderName, "plugin:"+slug)
		res, err := decider.DecideByShortID(ctx, shortID, actor, decision, ev.Note)
		if err != nil {
			releaseOnError()
			return HandleEventAck{}, nil, err
		}

		terminalCard := buildTerminalCard(shortID, ev.CardID, res)
		originHint := firstNonEmpty(ev.ChannelHint, ev.SourceDriver, slug)
		postAck := func() {
			updCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			s.pushTerminalCardUpdate(updCtx, slug, originHint, shortID, ev.ExternalThreadKey, ev.ExternalMessageID, terminalCard)
		}

		s.publishChannelEvent(ctx, "channel.card_action.decided", slug, map[string]any{
			"slug":        slug,
			"approval_id": res.ApprovalID,
			"short_id":    shortID,
			"decision":    res.Status,
			"actor":       actor,
		})

		return HandleEventAck{
			OK:           true,
			Status:       "decided",
			Message:      fmt.Sprintf("approval %s marked %s", res.ApprovalID, res.Status),
			ApprovalID:   res.ApprovalID,
			Decision:     res.Status,
			ProcessingMS: time.Since(started).Milliseconds(),
		}, postAck, nil

	case EventTypeInboundMessage:
		// Check for plaintext approval commands (/批准 <shortID> / /驳回 <shortID> / /approve / /reject).
		if decision, shortID, cmdNote, isCmd := imcard.ParsePlaintextCommand(ev.ContentMarkdown); isCmd {
			s.mu.RLock()
			decider := s.decider
			s.mu.RUnlock()
			if decider != nil {
				actor := firstNonEmpty(ev.SenderHandle, ev.SenderName, "channel:"+slug)
				res, err := decider.DecideByShortID(ctx, shortID, actor, decision, cmdNote)
				if err != nil {
					releaseOnError()
					return HandleEventAck{}, nil, err
				}
				terminalCard := buildTerminalCard(shortID, ev.CardID, res)
				originHint := firstNonEmpty(ev.ChannelHint, ev.SourceDriver, slug)
				postAck := func() {
					updCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					s.pushTerminalCardUpdate(updCtx, slug, originHint, shortID, ev.ExternalThreadKey, ev.ExternalMessageID, terminalCard)
				}
				return HandleEventAck{
					OK:           true,
					Status:       "decided",
					Message:      fmt.Sprintf("plaintext command %s applied to %s", res.Status, res.ApprovalID),
					ApprovalID:   res.ApprovalID,
					Decision:     res.Status,
					ProcessingMS: time.Since(started).Milliseconds(),
				}, postAck, nil
			}
		}

		// Standard inbound text/file flow -> persist seamlessly into Space VFS & unified conversations.
		s.mu.RLock()
		sink := s.inboundSink
		defaultSpace := s.defaultSpace
		s.mu.RUnlock()

		ack := HandleEventAck{
			OK:           true,
			Status:       "accepted",
			ProcessingMS: time.Since(started).Milliseconds(),
		}

		if sink != nil {
			attachments, err := decodeInboundAttachments(ev.Attachments)
			if err != nil {
				releaseOnError()
				return HandleEventAck{}, nil, fmt.Errorf("%w: decode attachments: %v", ErrInvalidInput, err)
			}
			sentAt := ev.OccurredAt
			if sentAt.IsZero() {
				sentAt = time.Now().UTC()
			}
			sourceDriver := normalizeConversationSourceDriver(ev.SourceDriver, slug)
			orgID, channelID := s.resolveInboundChannelMeta(ctx, slug, ev.ChannelHint, sourceDriver)
			rec, err := sink.RecordInbound(ctx, InboundRecordInput{
				OrgID:             orgID,
				SpaceSlug:         firstNonEmpty(ev.SpaceSlug, defaultSpace),
				ChannelID:         channelID,
				ChannelSlug:       slug,
				SourceDriver:      sourceDriver,
				ExternalThreadKey: firstNonEmpty(ev.ExternalThreadKey, ev.SenderHandle, slug),
				ExternalMessageID: firstNonEmpty(ev.ExternalMessageID, ev.DeliveryID),
				SenderHandle:      ev.SenderHandle,
				SenderName:        ev.SenderName,
				IsGroup:           ev.IsGroup,
				GroupSpaceID:      ev.GroupSpaceID,
				ContentMarkdown:   ev.ContentMarkdown,
				Attachments:       attachments,
				SentAt:            sentAt,
			})
			if err != nil {
				releaseOnError()
				return HandleEventAck{}, nil, err
			}
			ack.Status = "recorded"
			ack.ConversationID = rec.ConversationID
			ack.MessageSeq = rec.MessageSeq
			ack.AttachmentURIs = rec.AttachmentURIs
			ack.ProcessingMS = time.Since(started).Milliseconds()
		}

		s.publishChannelEvent(ctx, "channel.inbound.received", slug, map[string]any{
			"slug":            slug,
			"conversation_id": ack.ConversationID,
			"attachments":     len(ack.AttachmentURIs),
		})
		return ack, nil, nil

	default:
		return HandleEventAck{
			OK:           true,
			Status:       "ignored",
			ProcessingMS: time.Since(started).Milliseconds(),
		}, nil, nil
	}
}

func (s *Service) claimDelivery(key string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if exp, exists := s.seenDeliveries[key]; exists {
		if now.Before(exp) {
			return false
		}
		delete(s.seenDeliveries, key)
	}
	maxCap := s.maxSeenDeliveries
	if maxCap <= 0 {
		maxCap = defaultMaxSeenDeliveries
	}
	if len(s.seenDeliveries) >= maxCap {
		s.sweepSeenDeliveriesLocked(now, maxCap-1)
	}
	s.seenDeliveries[key] = now.Add(s.idempotencyTTL)
	return true
}

func (s *Service) releaseDelivery(key string) {
	s.mu.Lock()
	delete(s.seenDeliveries, key)
	s.mu.Unlock()
}

func (s *Service) publishChannelEvent(ctx context.Context, evtType, slug string, data map[string]any) {
	if s.bus == nil {
		return
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        evtType,
		Source:      eventSourceChannels,
		SubjectURI:  "fdb://system/channel/" + slug,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

func parseActionCallbackToken(token string) (decision, shortID string, ok bool) {
	tok := strings.TrimSpace(token)
	switch {
	case strings.HasPrefix(tok, "apv:ok:"):
		id := strings.TrimPrefix(tok, "apv:ok:")
		return "approved", id, id != ""
	case strings.HasPrefix(tok, "apv:no:"):
		id := strings.TrimPrefix(tok, "apv:no:")
		return "rejected", id, id != ""
	case strings.HasPrefix(tok, "approve:"):
		id := strings.TrimPrefix(tok, "approve:")
		return "approved", id, id != ""
	case strings.HasPrefix(tok, "reject:"):
		id := strings.TrimPrefix(tok, "reject:")
		return "rejected", id, id != ""
	default:
		return "", "", false
	}
}

func decodeInboundAttachments(in []bridge.InboundAttachment) ([]InboundAttachmentInput, error) {
	if len(in) == 0 {
		return nil, nil
	}
	out := make([]InboundAttachmentInput, 0, len(in))
	var totalBytes int64
	for _, att := range in {
		var content []byte
		trimmed := strings.TrimSpace(att.ContentBase64)
		if trimmed != "" {
			// Fast pre-allocation guard before streaming base64 decode.
			if int64(len(trimmed))*3/4 > MaxInboundAttachmentBytes+4 {
				return nil, fmt.Errorf("attachment %q exceeds %d bytes limit", att.FileName, MaxInboundAttachmentBytes)
			}
			dec := base64.NewDecoder(base64.StdEncoding, strings.NewReader(trimmed))
			var err error
			content, err = io.ReadAll(io.LimitReader(dec, MaxInboundAttachmentBytes+1))
			if err != nil {
				return nil, fmt.Errorf("attachment %q invalid base64: %w", att.FileName, err)
			}
			if int64(len(content)) > MaxInboundAttachmentBytes {
				return nil, fmt.Errorf("attachment %q exceeds %d bytes limit", att.FileName, MaxInboundAttachmentBytes)
			}
			totalBytes += int64(len(content))
			if totalBytes > MaxInboundTotalAttachmentsBytes {
				return nil, fmt.Errorf("inbound attachments exceed %d total bytes limit", MaxInboundTotalAttachmentsBytes)
			}
		}
		out = append(out, InboundAttachmentInput{
			FileName:   att.FileName,
			MimeType:   att.MimeType,
			Content:    content,
			ContentURL: att.ContentURL,
		})
	}
	return out, nil
}

func extractBearerOrPluginToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := bridge.ExtractPluginToken(r); tok != "" {
		return tok
	}
	return strings.TrimSpace(r.URL.Query().Get("token"))
}

// normalizeConversationSourceDriver maps plugin adapter/channel hints onto values permitted by
// PG17 conversations_source_driver_check (official IM names or "plugin:<slug>").
func normalizeConversationSourceDriver(raw, slug string) string {
	cand := strings.ToLower(strings.TrimSpace(raw))
	if cand == "" {
		cand = strings.ToLower(strings.TrimSpace(slug))
	}
	if strings.HasPrefix(cand, "plugin:") {
		return cand
	}
	stripped := strings.TrimPrefix(cand, "channel-")
	switch stripped {
	case "fdbase", "feishu", "wecom", "dingtalk", "slack", "telegram", "discord",
		"email_imap", "email_oauth2", "file_import":
		return stripped
	case "wechat-clawbot", "wechat_clawbot":
		return "wechat_clawbot"
	case "whatsapp-cloud", "whatsapp_cloud":
		return "whatsapp_cloud"
	case "teams", "ms_teams", "ms-teams", "msteams":
		return "ms_teams"
	case "":
		return "plugin:unknown"
	default:
		return "plugin:" + stripped
	}
}

func (s *Service) resolveInboundChannelMeta(ctx context.Context, slug, channelHint, sourceDriver string) (orgID, channelID string) {
	if verified, ok := verifiedChannelFromContext(ctx); ok {
		return verified.OrgID, verified.ID
	}
	if s.store == nil {
		return "", ""
	}
	seen := make(map[string]bool, 6)
	candidates := make([]string, 0, 6)
	addCand := func(c string) {
		c = strings.ToLower(strings.TrimSpace(c))
		if c == "" || seen[c] {
			return
		}
		seen[c] = true
		candidates = append(candidates, c)
	}

	if norm := imcard.NormalizeAdapterRouteKey(channelHint); norm != "" {
		addCand("channel-" + norm)
		addCand(norm)
	}
	addCand(channelHint)
	if norm := imcard.NormalizeAdapterRouteKey(sourceDriver); norm != "" {
		addCand("channel-" + norm)
		addCand(norm)
	}
	addCand(slug)

	for _, c := range candidates {
		matches, err := s.store.ListBySlugAnyOrg(ctx, c)
		if err != nil || len(matches) == 0 {
			continue
		}
		// Filter enabled matches first; fail closed (never guess another tenant's OrgID) if
		// multiple distinct organizations own an enabled channel with the same unverified slug!
		var enabled []Channel
		for _, m := range matches {
			if m.Enabled {
				enabled = append(enabled, m)
			}
		}
		pool := enabled
		if len(pool) == 0 {
			pool = matches
		}
		distinctOrgs := make(map[string]struct{}, len(pool))
		for _, m := range pool {
			distinctOrgs[m.OrgID] = struct{}{}
		}
		if len(distinctOrgs) == 1 {
			return pool[0].OrgID, pool[0].ID
		}
		return "", ""
	}
	return "", ""
}
