package channels

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	defaultIdempotencyTTL    = 15 * time.Minute
	defaultMaxSeenDeliveries = 10000
	defaultCardDeliveryTTL   = 7 * 24 * time.Hour
	defaultMaxCardDeliveries = 10000
	defaultSeenNoticeTTL     = 24 * time.Hour
	defaultMaxSeenNotices    = 4096
	eventSourceChannels      = "fdbase/core/channels"

	// EventChannelCardUpdated is the low-frequency platform/ha ControlSignal type broadcast
	// across replicas when a terminal approval card update should be applied on peer channels.
	EventChannelCardUpdated = "channel_card_updated"

	// Canonical normalized channel event types used by Mode B HMAC webhooks and builtin drivers.
	EventTypeInboundMessage = "inbound_message"
	EventTypeCardAction     = "card_action"
	EventTypeSendCard       = "send_card"
)

var (
	ErrUnknownActionToken = errors.New("channels: unrecognized card callback_token")
	ErrDeciderUnavailable = errors.New("channels: approval decider is not configured")
)

// InboundAttachmentInput carries decoded attachment bytes/URL to persist into a Space VFS.
type InboundAttachmentInput struct {
	FileName   string `json:"file_name"`
	MimeType   string `json:"mime_type,omitempty"`
	Content    []byte `json:"-"`
	ContentURL string `json:"content_url,omitempty"`
}

// InboundRecordInput carries a normalized inbound channel message for Space VFS + unified conversations.
type InboundRecordInput struct {
	OrgID             string                   `json:"org_id,omitempty"`
	SpaceSlug         string                   `json:"space_slug,omitempty"`
	ChannelID         string                   `json:"channel_id,omitempty"`
	ChannelSlug       string                   `json:"channel_slug,omitempty"`
	SourceDriver      string                   `json:"source_driver"`
	ExternalThreadKey string                   `json:"external_thread_key"`
	ExternalMessageID string                   `json:"external_message_id,omitempty"`
	SenderHandle      string                   `json:"sender_handle"`
	SenderName        string                   `json:"sender_name,omitempty"`
	IsGroup           bool                     `json:"is_group,omitempty"`
	GroupSpaceID      string                   `json:"group_space_id,omitempty"`
	ContentMarkdown   string                   `json:"content_md"`
	Attachments       []InboundAttachmentInput `json:"attachments,omitempty"`
	SentAt            time.Time                `json:"sent_at"`
}

// InboundRecordResult reports the Space VFS URIs and unified conversation message sequence created.
type InboundRecordResult struct {
	ConversationID string   `json:"conversation_id"`
	MessageSeq     int64    `json:"message_seq"`
	AttachmentURIs []string `json:"attachment_uris,omitempty"`
	Deduplicated   bool     `json:"deduplicated,omitempty"`
}

// InboundSink decouples channel ingress from concrete Space VFS and conversations storage implementations.
type InboundSink interface {
	RecordInbound(ctx context.Context, in InboundRecordInput) (InboundRecordResult, error)
}

// ApprovalDecisionResult summarizes the terminal outcome returned by ApprovalDecider.
type ApprovalDecisionResult struct {
	ApprovalID   string                 `json:"approval_id"`
	Status       string                 `json:"status"` // "approved" | "rejected"
	DecidedBy    string                 `json:"decided_by,omitempty"`
	DecisionNote string                 `json:"decision_note,omitempty"`
	UpdatedCard  *extsdk.AbstractCardIR `json:"updated_card,omitempty"`
}

// ApprovalDecider decouples channel callbacks (button click / "/批准" / "/驳回") from approvals.Service.Decide.
type ApprovalDecider interface {
	DecideByShortID(ctx context.Context, shortID, actor, decision, note string) (ApprovalDecisionResult, error)
}

// PluginEvent is the normalized event payload accepted by Service.HandlePluginEvent from both
// Mode A Reverse WebSocket plugins, Mode B HMAC Webhooks, and the 3 official builtin drivers.
type PluginEvent struct {
	DeliveryID        string                     `json:"delivery_id,omitempty"`
	Type              string                     `json:"type"` // "inbound_message" | "card_action" | "hello" | "manifest"
	ChannelHint       string                     `json:"channel_hint,omitempty"`
	SourceDriver      string                     `json:"source_driver,omitempty"`
	SpaceSlug         string                     `json:"space_slug,omitempty"`
	ExternalThreadKey string                     `json:"external_thread_key,omitempty"`
	ExternalMessageID string                     `json:"external_message_id,omitempty"`
	SenderHandle      string                     `json:"sender_handle,omitempty"`
	SenderName        string                     `json:"sender_name,omitempty"`
	IsGroup           bool                       `json:"is_group,omitempty"`
	GroupSpaceID      string                     `json:"group_space_id,omitempty"`
	ContentMarkdown   string                     `json:"content_md,omitempty"`
	Attachments       []bridge.InboundAttachment `json:"attachments,omitempty"`
	CardID            string                     `json:"card_id,omitempty"`
	ActionID          string                     `json:"action_id,omitempty"`
	CallbackToken     string                     `json:"callback_token,omitempty"`
	Note              string                     `json:"note,omitempty"`
	OccurredAt        time.Time                  `json:"occurred_at,omitempty"`
}

// HandleEventAck is the fast-path (<500ms) idempotent acknowledgement returned by HandlePluginEvent.
type HandleEventAck struct {
	OK             bool     `json:"ok"`
	Status         string   `json:"status"` // "accepted" | "decided" | "recorded" | "duplicate" | "ignored"
	Message        string   `json:"message,omitempty"`
	ApprovalID     string   `json:"approval_id,omitempty"`
	Decision       string   `json:"decision,omitempty"`
	ConversationID string   `json:"conversation_id,omitempty"`
	MessageSeq     int64    `json:"message_seq,omitempty"`
	AttachmentURIs []string `json:"attachment_uris,omitempty"`
	ProcessingMS   int64    `json:"processing_ms"`
}

// BroadcastResult reports per-channel delivery status for BroadcastApprovalCard.
type BroadcastResult struct {
	Slug          string          `json:"slug"`
	Transport     string          `json:"transport"` // "builtin" | "reverse_ws"
	Tier          bridge.CardTier `json:"tier"`
	ExternalMsgID string          `json:"external_msg_id,omitempty"`
	OK            bool            `json:"ok"`
	Error         string          `json:"error,omitempty"`
}

// CardDeliveryRef identifies a delivered interactive card message on a channel so
// terminal approval updates can patch or replace the original message.
type CardDeliveryRef struct {
	Slug          string `json:"slug"`
	ChannelID     string `json:"channel_id,omitempty"`
	IsBuiltin     bool   `json:"is_builtin"`
	ThreadKey     string `json:"thread_key,omitempty"`
	ExternalMsgID string `json:"external_msg_id,omitempty"`
}

// CardDeliveryStore optionally persists interactive card delivery references across replicas.
type CardDeliveryStore interface {
	RecordCardDelivery(ctx context.Context, shortID string, ref CardDeliveryRef, ttl time.Duration) error
	ConsumeCardDeliveries(ctx context.Context, shortID string) ([]CardDeliveryRef, error)
}

// ControlBus is the minimal platform/ha.ControlBus subset required for multi-replica
// terminal card update fan-out.
type ControlBus interface {
	Publish(ctx context.Context, sig ha.ControlSignal) error
	Subscribe(eventType string, handler ha.SignalHandler) func()
}

// ServiceConfig configures the unified channels.Service dispatcher.
type ServiceConfig struct {
	Store             *Store
	Hub               *bridge.ReverseWSHub
	WebhookVerifier   *bridge.WebhookVerifier
	EventBus          drivers.EventBus
	Locker            drivers.Locker
	InboundSink       InboundSink
	ApprovalDecider   ApprovalDecider
	PublicBaseURL     string
	PWASignSecret     string
	DefaultSpace      string
	IdempotencyTTL    time.Duration
	MaxSeenDeliveries int
	CardDeliveryTTL   time.Duration
	MaxCardDeliveries int
	SeenNoticeTTL     time.Duration
	MaxSeenNotices    int
	CardDeliveryStore CardDeliveryStore
	HABus             ControlBus
	OutboundNetPolicy *netsec.Policy
}

type cardDeliveryEntry struct {
	refs      []CardDeliveryRef
	updatedAt time.Time
	expiresAt time.Time
}

type haCardUpdatePayload struct {
	ShortID string                 `json:"short_id"`
	Card    *extsdk.AbstractCardIR `json:"card"`
}

// Service coordinates the 3 official builtin drivers, Mode A Reverse WS plugins, Mode B HMAC Webhooks,
// seamless inbound Space VFS/conversation recording, and 0-memory HITL approval card broadcasting & callbacks.
type Service struct {
	store             *Store
	hub               *bridge.ReverseWSHub
	webhookVerifier   *bridge.WebhookVerifier
	bus               drivers.EventBus
	locker            drivers.Locker
	inboundSink       InboundSink
	decider           ApprovalDecider
	publicBaseURL     string
	pwaSignSecret     string
	defaultSpace      string
	idempotencyTTL    time.Duration
	maxSeenDeliveries int
	cardDeliveryTTL   time.Duration
	maxCardDeliveries int
	seenNoticeTTL     time.Duration
	maxSeenNotices    int
	outboundPolicy    netsec.Policy
	nowFn             func() time.Time

	mu                sync.RWMutex
	builtins          map[string]*SupervisedDriver
	defaultThreads    map[string]string
	seenDeliveries    map[string]time.Time
	cardDeliveries    map[string]cardDeliveryEntry
	seenNotices       map[string]time.Time
	cardDeliveryStore CardDeliveryStore
	haBus             ControlBus
	haUnsub           func()
}

// NewService constructs a unified channel Service and automatically binds itself as the frame handler
// on cfg.Hub (if provided) so Reverse WS plugin frames are handled end-to-end.
func NewService(cfg ServiceConfig) *Service {
	verifier := cfg.WebhookVerifier
	if verifier == nil {
		verifier = bridge.NewWebhookVerifier()
	}
	hub := cfg.Hub
	if hub == nil {
		hub = bridge.NewReverseWSHub()
	}
	ttl := cfg.IdempotencyTTL
	if ttl <= 0 {
		ttl = defaultIdempotencyTTL
	}
	maxSeen := cfg.MaxSeenDeliveries
	if maxSeen <= 0 {
		maxSeen = defaultMaxSeenDeliveries
	}
	cardTTL := cfg.CardDeliveryTTL
	if cardTTL <= 0 {
		cardTTL = defaultCardDeliveryTTL
	}
	maxCards := cfg.MaxCardDeliveries
	if maxCards <= 0 {
		maxCards = defaultMaxCardDeliveries
	}
	noticeTTL := cfg.SeenNoticeTTL
	if noticeTTL <= 0 {
		noticeTTL = defaultSeenNoticeTTL
	}
	maxNotices := cfg.MaxSeenNotices
	if maxNotices <= 0 {
		maxNotices = defaultMaxSeenNotices
	}
	outboundPolicy := defaultChannelOutboundPolicy()
	if cfg.OutboundNetPolicy != nil {
		outboundPolicy = *cfg.OutboundNetPolicy
		outboundPolicy.DisableProxy = true
	}

	s := &Service{
		store:             cfg.Store,
		hub:               hub,
		webhookVerifier:   verifier,
		bus:               cfg.EventBus,
		locker:            cfg.Locker,
		inboundSink:       cfg.InboundSink,
		decider:           cfg.ApprovalDecider,
		publicBaseURL:     strings.TrimRight(strings.TrimSpace(cfg.PublicBaseURL), "/"),
		pwaSignSecret:     strings.TrimSpace(cfg.PWASignSecret),
		defaultSpace:      strings.TrimSpace(cfg.DefaultSpace),
		idempotencyTTL:    ttl,
		maxSeenDeliveries: maxSeen,
		cardDeliveryTTL:   cardTTL,
		maxCardDeliveries: maxCards,
		seenNoticeTTL:     noticeTTL,
		maxSeenNotices:    maxNotices,
		outboundPolicy:    outboundPolicy,
		nowFn:             func() time.Time { return time.Now().UTC() },
		builtins:          make(map[string]*SupervisedDriver),
		defaultThreads:    make(map[string]string),
		seenDeliveries:    make(map[string]time.Time),
		cardDeliveries:    make(map[string]cardDeliveryEntry),
		seenNotices:       make(map[string]time.Time),
		cardDeliveryStore: cfg.CardDeliveryStore,
	}

	s.hub.SetInboundHandler(s.handleReverseWSInbound)
	if cfg.HABus != nil {
		s.AttachHABus(cfg.HABus)
	}
	return s
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

// SetCardDeliveryStore attaches (or detaches when nil) a shared multi-replica CardDeliveryStore.
func (s *Service) SetCardDeliveryStore(store CardDeliveryStore) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.cardDeliveryStore = store
	s.mu.Unlock()
}

// AttachHABus wires a platform/ha ControlBus so terminal approval card updates fan out
// to peer replicas that own the target channel drivers. Returns an idempotent detach func.
func (s *Service) AttachHABus(bus ControlBus) func() {
	if s == nil {
		return func() {}
	}
	s.mu.Lock()
	if s.haUnsub != nil {
		prev := s.haUnsub
		s.haUnsub = nil
		s.haBus = nil
		s.mu.Unlock()
		prev()
		s.mu.Lock()
	}
	if bus == nil {
		s.mu.Unlock()
		return func() {}
	}
	s.haBus = bus
	unsub := bus.Subscribe(EventChannelCardUpdated, s.handleRemoteCardUpdateSignal)
	s.haUnsub = unsub
	s.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			if unsub != nil {
				unsub()
			}
			s.mu.Lock()
			if s.haBus == bus {
				s.haBus = nil
				s.haUnsub = nil
			}
			s.mu.Unlock()
		})
	}
}

func (s *Service) handleRemoteCardUpdateSignal(ctx context.Context, sig ha.ControlSignal) {
	if len(sig.Data) == 0 {
		return
	}
	var payload haCardUpdatePayload
	if err := json.Unmarshal(sig.Data, &payload); err != nil {
		return
	}
	shortID := strings.TrimSpace(payload.ShortID)
	if shortID == "" {
		shortID = strings.TrimSpace(sig.ApprovalID)
	}
	if shortID == "" || payload.Card == nil {
		return
	}
	refs := s.consumeLocalCardDeliveries(shortID)
	for _, ref := range refs {
		s.sendSingleCardUpdate(ctx, ref, payload.Card)
	}
}

// SweepExpiredState purges expired entries and enforces configured capacity ceilings across
// seenDeliveries, cardDeliveries, and seenNotices. Returns the number of evicted map keys.
func (s *Service) SweepExpiredState(now time.Time) int {
	if s == nil {
		return 0
	}
	if now.IsZero() {
		now = s.now()
	} else {
		now = now.UTC()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	evicted := 0
	evicted += s.sweepSeenDeliveriesLocked(now, s.maxSeenDeliveries)
	evicted += s.sweepCardDeliveriesLocked(now, s.maxCardDeliveries)
	evicted += s.sweepSeenNoticesLocked(now, s.maxSeenNotices)
	return evicted
}

func defaultChannelOutboundPolicy() netsec.Policy {
	allowPrivate := strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_PRIVATE_WEBHOOKS")), "true")
	return netsec.Policy{
		AllowPrivateLAN: allowPrivate,
		AllowLoopback:   allowPrivate,
		DisableProxy:    true,
	}
}

func (s *Service) currentOutboundPolicy() netsec.Policy {
	if s == nil {
		return defaultChannelOutboundPolicy()
	}
	s.mu.RLock()
	p := s.outboundPolicy
	s.mu.RUnlock()
	p.DisableProxy = true
	return p
}

// Store returns the underlying PG17 im_channels Store.
func (s *Service) Store() *Store { return s.store }

// Hub returns the underlying Mode A ReverseWSHub.
func (s *Service) Hub() *bridge.ReverseWSHub { return s.hub }

// SetInboundSink updates the InboundSink callback.
func (s *Service) SetInboundSink(sink InboundSink) {
	s.mu.Lock()
	s.inboundSink = sink
	s.mu.Unlock()
}

// SetApprovalDecider updates the ApprovalDecider callback.
func (s *Service) SetApprovalDecider(decider ApprovalDecider) {
	s.mu.Lock()
	s.decider = decider
	s.mu.Unlock()
}

// RegisterBuiltin registers one of the 3 official builtin drivers under slug (e.g. "feishu", "wecom", "email")
// with an optional defaultTarget thread/chat/email address for outbound broadcasts.
func (s *Service) RegisterBuiltin(slug string, drv BuiltinDriver, defaultTarget string) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" || drv == nil {
		return
	}
	s.mu.Lock()
	s.builtins[slug] = NewSupervisedDriver(slug, drv)
	if strings.TrimSpace(defaultTarget) != "" {
		s.defaultThreads[slug] = strings.TrimSpace(defaultTarget)
	}
	s.mu.Unlock()
}

// SetDefaultThread sets the default outbound target thread/chat/email for a channel slug.
func (s *Service) SetDefaultThread(slug, threadKey string) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return
	}
	s.mu.Lock()
	s.defaultThreads[slug] = strings.TrimSpace(threadKey)
	s.mu.Unlock()
}

// StartBuiltins launches all registered builtin drivers in isolated recover()-guarded goroutines.
func (s *Service) StartBuiltins(ctx context.Context) error {
	s.mu.RLock()
	list := make([]*SupervisedDriver, 0, len(s.builtins))
	slugs := make([]string, 0, len(s.builtins))
	for slug, sd := range s.builtins {
		slugs = append(slugs, slug)
		list = append(list, sd)
	}
	s.mu.RUnlock()

	for i, sd := range list {
		slug := slugs[i]
		if err := sd.Start(ctx, func(evCtx context.Context, dev DriverEvent) {
			_, _ = s.HandlePluginEvent(evCtx, slug, driverEventToPluginEvent(dev))
		}); err != nil {
			return err
		}
	}
	return nil
}

// StopBuiltins gracefully stops all registered builtin drivers.
func (s *Service) StopBuiltins(ctx context.Context) error {
	s.mu.RLock()
	list := make([]*SupervisedDriver, 0, len(s.builtins))
	for _, sd := range s.builtins {
		list = append(list, sd)
	}
	s.mu.RUnlock()

	var firstErr error
	for _, sd := range list {
		if err := sd.Stop(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// BuiltinHealth returns health & circuit-breaker snapshots for all registered builtin drivers.
func (s *Service) BuiltinHealth() map[string]DriverHealth {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]DriverHealth, len(s.builtins))
	for slug, sd := range s.builtins {
		out[slug] = sd.Health()
	}
	return out
}

// AcceptPluginWS authenticates a Mode A Reverse WebSocket plugin connection against the stored
// channel webhook_secret (when a Store is configured) and delegates to ReverseWSHub.AcceptPlugin.
func (s *Service) AcceptPluginWS(w http.ResponseWriter, r *http.Request, slug string) error {
	authVerifier := func(ctx context.Context, pluginSlug string, req *http.Request) error {
		if s.store == nil {
			return nil
		}
		sec, err := s.store.GetSecretsBySlug(ctx, pluginSlug)
		if err != nil {
			return err
		}
		if !sec.Channel.Enabled {
			return errors.New("channel is disabled")
		}
		if strings.TrimSpace(sec.WebhookSecret) == "" {
			return nil
		}
		token := extractBearerOrPluginToken(req)
		if token == "" {
			return errors.New("missing plugin bearer token")
		}
		if subtle.ConstantTimeCompare([]byte(token), []byte(sec.WebhookSecret)) != 1 {
			return errors.New("invalid plugin bearer token")
		}
		return nil
	}
	return s.hub.AcceptPlugin(w, r, slug, authVerifier)
}

// VerifyAndHandleWebhook verifies a Mode B HMAC-signed HTTP webhook request (±300s replay window +
// constant-time sha256=<hex> + delivery_id dedupe) and routes the decoded PluginEvent into HandlePluginEvent.
func (s *Service) VerifyAndHandleWebhook(ctx context.Context, slug, timestampHeader, sigHeader, deliveryID string, body []byte) (HandleEventAck, error) {
	if s.store == nil {
		return HandleEventAck{}, fmt.Errorf("%w: store is required to resolve webhook secret", ErrInvalidInput)
	}
	sec, err := s.store.GetSecretsBySlug(ctx, slug)
	if err != nil {
		return HandleEventAck{}, err
	}
	if !sec.Channel.Enabled {
		return HandleEventAck{}, fmt.Errorf("%w: channel %q is disabled", ErrInvalidInput, slug)
	}
	if err := s.webhookVerifier.Verify(sec.WebhookSecret, timestampHeader, sigHeader, deliveryID, body); err != nil {
		return HandleEventAck{}, err
	}
	var ev PluginEvent
	if err := json.Unmarshal(body, &ev); err != nil {
		return HandleEventAck{}, fmt.Errorf("%w: invalid plugin event JSON: %v", ErrInvalidInput, err)
	}
	if ev.DeliveryID == "" {
		ev.DeliveryID = deliveryID
	}
	return s.HandlePluginEvent(ctx, slug, ev)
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

	ack, postAck, err := s.handlePluginEventInternal(ctx, slug, ev)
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

func (s *Service) handlePluginEventInternal(ctx context.Context, slug string, ev PluginEvent) (HandleEventAck, func(), error) {
	started := time.Now()
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return HandleEventAck{}, nil, fmt.Errorf("%w: channel slug is required", ErrInvalidInput)
	}

	deliveryKey := ""
	if trimmedID := strings.TrimSpace(ev.DeliveryID); trimmedID != "" {
		deliveryKey = slug + ":" + trimmedID
		if !s.claimDelivery(deliveryKey, started.UTC()) {
			return HandleEventAck{
				OK:           true,
				Status:       "duplicate",
				Message:      "event already processed",
				ProcessingMS: time.Since(started).Milliseconds(),
			}, nil, nil
		}
	}

	releaseOnError := func() {
		if deliveryKey != "" {
			s.releaseDelivery(deliveryKey)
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
		if decision, shortID, cmdNote, isCmd := bridge.ParsePlaintextCommand(ev.ContentMarkdown); isCmd {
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

// BroadcastApprovalCard fans out an AbstractCardIR concurrently across all registered builtin drivers
// and all currently connected Mode A Reverse WS plugins, automatically applying 3-tier degradation
// according to each target channel's CardCapability.
func (s *Service) BroadcastApprovalCard(ctx context.Context, card *extsdk.AbstractCardIR) ([]BroadcastResult, error) {
	if card == nil {
		return nil, bridge.ErrNilCard
	}
	if err := card.Validate(); err != nil {
		return nil, err
	}

	s.mu.Lock()
	s.sweepSeenNoticesLocked(s.now(), s.maxSeenNotices)
	s.mu.Unlock()

	type target struct {
		slug       string
		resultSlug string
		channelID  string
		isBuiltin  bool
		driver     BuiltinDriver
		threadKey  string
		cap        bridge.CardCapability
	}

	s.mu.RLock()
	targets := make([]target, 0, len(s.builtins))
	for slug, sd := range s.builtins {
		cap := s.enrichCapability(sd.Driver().Capability())
		targets = append(targets, target{
			slug:       slug,
			resultSlug: slug,
			channelID:  slug,
			isBuiltin:  true,
			driver:     sd.Driver(),
			threadKey:  s.defaultThreads[slug],
			cap:        cap,
		})
	}
	defaultThreadsSnap := make(map[string]string, len(s.defaultThreads))
	for k, v := range s.defaultThreads {
		defaultThreadsSnap[k] = v
	}
	s.mu.RUnlock()

	connectedSlugs := s.hub.ConnectedSlugs()
	dedicatedAdapters := make(map[string]bool, len(connectedSlugs))
	for _, slug := range connectedSlugs {
		info, ok := s.hub.PluginInfo(slug)
		if !ok || len(info.Adapters) <= 1 {
			dedicatedAdapters[bridge.NormalizeAdapterRouteKey(slug)] = true
			if ok && len(info.Adapters) == 1 {
				dedicatedAdapters[bridge.NormalizeAdapterRouteKey(info.Adapters[0])] = true
			}
		}
	}

	for _, slug := range connectedSlugs {
		info, hasInfo := s.hub.PluginInfo(slug)
		if hasInfo && len(info.Adapters) > 1 {
			for _, adp := range info.Adapters {
				norm := bridge.NormalizeAdapterRouteKey(adp)
				if dedicatedAdapters[norm] {
					continue
				}
				adpCap, ok := bridge.ResolveAdapterCardCapability(adp)
				if !ok {
					adpCap = info.CardCap
				}
				adpCap = s.enrichCapability(adpCap)
				adpSlug := "channel-" + norm
				targets = append(targets, target{
					slug:       slug,
					resultSlug: adpSlug,
					channelID:  adp,
					isBuiltin:  false,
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
			isBuiltin:  false,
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
						Transport: transportLabel(t.isBuiltin),
						Tier:      t.cap.ResolveTier(),
						OK:        false,
						Error:     fmt.Sprintf("panic: %v", r),
					}
				}
			}()

			rendered, err := bridge.RenderCard(card, t.cap)
			if err != nil {
				results[idx] = BroadcastResult{
					Slug:      t.resultSlug,
					Transport: transportLabel(t.isBuiltin),
					Tier:      t.cap.ResolveTier(),
					OK:        false,
					Error:     err.Error(),
				}
				return
			}

			if t.isBuiltin {
				extMsgID, err := t.driver.SendCard(ctx, t.threadKey, card)
				if err != nil {
					results[idx] = BroadcastResult{
						Slug:      t.resultSlug,
						Transport: TransportBuiltin,
						Tier:      rendered.Tier,
						OK:        false,
						Error:     err.Error(),
					}
					return
				}
				s.recordCardDelivery(shortID, CardDeliveryRef{
					Slug:          t.slug,
					ChannelID:     t.channelID,
					IsBuiltin:     true,
					ThreadKey:     t.threadKey,
					ExternalMsgID: extMsgID,
				})
				results[idx] = BroadcastResult{
					Slug:          t.resultSlug,
					Transport:     TransportBuiltin,
					Tier:          rendered.Tier,
					ExternalMsgID: extMsgID,
					OK:            true,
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
				IsBuiltin:     false,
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
// It checks in-process registered builtin drivers first, then live Mode A Reverse WS plugins, and finally
// falls back to stored PG17 channel credentials (Feishu OpenAPI, WeCom OpenAPI, or Mode B HTTP Webhook)
// so scheduled workflows and targeted notifications work reliably even when builtin drivers are not pre-registered.
func (s *Service) SendCardToChannel(ctx context.Context, orgID, channelSlug, threadKey string, card *extsdk.AbstractCardIR) (BroadcastResult, error) {
	if card == nil {
		return BroadcastResult{}, bridge.ErrNilCard
	}
	if err := card.Validate(); err != nil {
		return BroadcastResult{}, err
	}

	slug := strings.ToLower(strings.TrimSpace(channelSlug))
	if slug == "" {
		return BroadcastResult{}, fmt.Errorf("%w: channel slug is required", ErrInvalidInput)
	}
	threadKey = strings.TrimSpace(threadKey)
	shortID := extractShortIDFromCard(card)

	// 1. Registered in-memory builtin driver.
	s.mu.RLock()
	sd, hasBuiltin := s.builtins[slug]
	defaultThread := s.defaultThreads[slug]
	s.mu.RUnlock()
	if hasBuiltin && sd != nil {
		cap := s.enrichCapability(sd.Driver().Capability())
		rendered, err := bridge.RenderCard(card, cap)
		if err != nil {
			return BroadcastResult{Slug: slug, Transport: TransportBuiltin, Tier: cap.ResolveTier(), OK: false, Error: err.Error()}, nil
		}
		effThread := firstNonEmpty(threadKey, defaultThread)
		extMsgID, err := sd.Driver().SendCard(ctx, effThread, card)
		if err != nil {
			return BroadcastResult{Slug: slug, Transport: TransportBuiltin, Tier: rendered.Tier, OK: false, Error: err.Error()}, nil
		}
		s.recordCardDelivery(shortID, CardDeliveryRef{
			Slug:          slug,
			IsBuiltin:     true,
			ThreadKey:     effThread,
			ExternalMsgID: extMsgID,
		})
		return BroadcastResult{
			Slug:          slug,
			Transport:     TransportBuiltin,
			Tier:          rendered.Tier,
			ExternalMsgID: extMsgID,
			OK:            true,
		}, nil
	}

	// 2. Live Mode A Reverse WebSocket plugin.
	if s.hub != nil && s.hub.IsConnected(slug) {
		cap, _ := s.hub.PluginCapability(slug)
		cap = s.enrichCapability(cap)
		rendered, err := bridge.RenderCard(card, cap)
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
			IsBuiltin:     false,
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

	// 3. Stored DB channel fallback (direct Feishu/WeCom OpenAPI or Mode B HTTP Webhook).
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
		cap := s.enrichCapability(bridge.CardCapability{
			Tier:             bridge.TierPlaintextCommand,
			MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
		})
		rendered, rErr := bridge.RenderCard(card, cap)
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
			sig := bridge.SignWebhook(sec.WebhookSecret, ts, bodyBytes)
			req.Header.Set(bridge.HeaderTimestamp, ts)
			req.Header.Set(bridge.HeaderSignature, sig)
			req.Header.Set(bridge.HeaderDeliveryID, uuid.NewString())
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
		// Builtin drivers backed by encrypted DB credentials.
		switch ch.Driver {
		case DriverFeishuLarkWS:
			var cfg FeishuConfig
			if len(sec.CredentialsRaw) > 0 {
				_ = json.Unmarshal(sec.CredentialsRaw, &cfg)
			}
			drv, drvErr := NewFeishuLarkWSDriver(cfg, newFeishuAPITransportWithPolicy(cfg, s.currentOutboundPolicy()))
			if drvErr != nil {
				return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, OK: false, Error: drvErr.Error()}, nil
			}
			effThread := firstNonEmpty(threadKey, defaultThread, cfg.DefaultReceiveID)
			extMsgID, sendErr := drv.SendCard(ctx, effThread, card)
			if sendErr != nil {
				return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, Tier: bridge.TierNativeCard, OK: false, Error: sendErr.Error()}, nil
			}
			return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, Tier: bridge.TierNativeCard, ExternalMsgID: extMsgID, OK: true}, nil

		case DriverWeComOpenWS, DriverWeComApp:
			var cfg WeComConfig
			if len(sec.CredentialsRaw) > 0 {
				_ = json.Unmarshal(sec.CredentialsRaw, &cfg)
			}
			if strings.TrimSpace(cfg.CorpID) == "" {
				if v, ok := sec.Credentials["app_id"].(string); ok {
					cfg.CorpID = strings.TrimSpace(v)
				}
			}
			if strings.TrimSpace(cfg.Secret) == "" {
				if v, ok := sec.Credentials["app_secret"].(string); ok {
					cfg.Secret = strings.TrimSpace(v)
				}
			}
			drv, drvErr := NewWeComOpenWSDriver(cfg, s.locker, newHTTPWeComTransportWithPolicy(cfg, s.currentOutboundPolicy()))
			if drvErr != nil {
				return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, OK: false, Error: drvErr.Error()}, nil
			}
			effThread := firstNonEmpty(threadKey, defaultThread, cfg.DefaultTarget)
			extMsgID, sendErr := drv.SendCard(ctx, effThread, card)
			if sendErr != nil {
				return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, Tier: bridge.TierNativeCard, OK: false, Error: sendErr.Error()}, nil
			}
			return BroadcastResult{Slug: ch.Slug, Transport: TransportBuiltin, Tier: bridge.TierNativeCard, ExternalMsgID: extMsgID, OK: true}, nil

		default:
			return BroadcastResult{
				Slug:      ch.Slug,
				Transport: ch.Transport,
				OK:        false,
				Error:     fmt.Sprintf("direct outbound dispatch is not configured for driver %q", ch.Driver),
			}, nil
		}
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
			bridge.NormalizeAdapterRouteKey(ref.ChannelID) == bridge.NormalizeAdapterRouteKey(originChannelHint)) {
			seenOrigin = true
		}
		s.sendSingleCardUpdate(ctx, ref, card)
	}
	// Always ensure the originating plugin/driver receives update_card even if the card was sent before tracking.
	if !seenOrigin && originSlug != "" {
		s.mu.RLock()
		_, isBuiltin := s.builtins[originSlug]
		s.mu.RUnlock()
		s.sendSingleCardUpdate(ctx, CardDeliveryRef{
			Slug:          originSlug,
			ChannelID:     firstNonEmpty(originChannelHint, originSlug),
			IsBuiltin:     isBuiltin,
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
	if ref.IsBuiltin {
		s.mu.RLock()
		sd := s.builtins[ref.Slug]
		s.mu.RUnlock()
		if sd != nil {
			_ = sd.Driver().UpdateCard(ctx, ref.ThreadKey, ref.ExternalMsgID, card)
		}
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
	rendered, _ := bridge.RenderCard(card, cap)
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

func (s *Service) enrichCapability(cap bridge.CardCapability) bridge.CardCapability {
	if cap.PWABaseURL == "" && s.publicBaseURL != "" {
		cap.PWABaseURL = s.publicBaseURL
	}
	if cap.LinkSigner == nil && s.pwaSignSecret != "" {
		secret := s.pwaSignSecret
		cap.LinkSigner = func(shortID, rawURL string) string {
			return bridge.SignPWALink(secret, rawURL, shortID, time.Now().UTC(), 24*time.Hour)
		}
	}
	return cap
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

func decodeInboundAttachments(in []bridge.InboundAttachment) ([]InboundAttachmentInput, error) {
	if len(in) == 0 {
		return nil, nil
	}
	out := make([]InboundAttachmentInput, 0, len(in))
	for _, att := range in {
		var content []byte
		if strings.TrimSpace(att.ContentBase64) != "" {
			var err error
			content, err = base64.StdEncoding.DecodeString(strings.TrimSpace(att.ContentBase64))
			if err != nil {
				return nil, fmt.Errorf("attachment %q invalid base64: %w", att.FileName, err)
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

func driverEventToPluginEvent(dev DriverEvent) PluginEvent {
	return PluginEvent{
		DeliveryID:        dev.DeliveryID,
		Type:              dev.Type,
		SourceDriver:      dev.Driver,
		SpaceSlug:         dev.SpaceSlug,
		ExternalThreadKey: dev.ExternalThreadKey,
		ExternalMessageID: dev.ExternalMessageID,
		SenderHandle:      dev.SenderHandle,
		SenderName:        dev.SenderName,
		IsGroup:           dev.IsGroup,
		GroupSpaceID:      dev.GroupSpaceID,
		ContentMarkdown:   dev.ContentMarkdown,
		Attachments:       dev.Attachments,
		CardID:            dev.CardID,
		ActionID:          dev.ActionID,
		CallbackToken:     dev.CallbackToken,
		Note:              dev.Note,
		OccurredAt:        dev.OccurredAt,
	}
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

// ChannelTestResult summarizes a non-destructive channel connectivity & configuration self-check.
// ChannelDiagnosticCheck reports a granular sub-check item for channel diagnostics UI.
type ChannelDiagnosticCheck struct {
	Key    string `json:"key"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

// ChannelTestResult reports a non-destructive connectivity / configuration self-check result for a channel.
type ChannelTestResult struct {
	OK        bool                     `json:"ok"`
	Status    string                   `json:"status"`
	Connected bool                     `json:"connected,omitempty"`
	LatencyMS int64                    `json:"latency_ms,omitempty"`
	Detail    string                   `json:"detail,omitempty"`
	Driver    string                   `json:"driver,omitempty"`
	Transport string                   `json:"transport,omitempty"`
	CheckedAt time.Time                `json:"checked_at,omitempty"`
	Checks    []ChannelDiagnosticCheck `json:"checks,omitempty"`
}

// TestChannel validates stored channel configuration, live Reverse WS connectivity, or builtin driver health.
func (s *Service) TestChannel(ctx context.Context, orgID, id string) (ChannelTestResult, error) {
	if s == nil || s.store == nil {
		return ChannelTestResult{}, fmt.Errorf("%w: channels store is not configured", ErrInvalidInput)
	}
	started := time.Now()
	sec, err := s.store.GetSecrets(ctx, orgID, id)
	if err != nil {
		return ChannelTestResult{}, err
	}
	ch := sec.Channel
	res := ChannelTestResult{
		Driver:    ch.Driver,
		Transport: ch.Transport,
		LatencyMS: time.Since(started).Milliseconds(),
		CheckedAt: time.Now().UTC(),
		Checks:    make([]ChannelDiagnosticCheck, 0, 4),
	}
	recordAndReturn := func(r ChannelTestResult) (ChannelTestResult, error) {
		r.LatencyMS = time.Since(started).Milliseconds()
		r.CheckedAt = time.Now().UTC()
		s.store.RecordLastCheck(ch.ID, r)
		return r, nil
	}

	res.Checks = append(res.Checks, ChannelDiagnosticCheck{
		Key:    "enabled",
		OK:     ch.Enabled,
		Detail: map[bool]string{true: "Channel is enabled", false: "Channel is disabled"}[ch.Enabled],
	})
	if !ch.Enabled {
		res.OK = false
		res.Status = "disabled"
		res.Detail = "Channel is currently disabled"
		return recordAndReturn(res)
	}

	switch ch.Transport {
	case TransportReverseWS:
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "credentials",
			OK:     ch.HasCredentials || ch.HasWebhookSecret,
			Detail: map[bool]string{true: "Encrypted credentials stored", false: "No credentials stored (optional for custom sidecar)"}[ch.HasCredentials || ch.HasWebhookSecret],
		})
		connected := s.hub != nil && s.hub.IsConnected(ch.Slug)
		res.Connected = connected
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "reverse_ws",
			OK:     connected,
			Detail: map[bool]string{true: "Reverse WS tunnel active", false: fmt.Sprintf("Awaiting sidecar on /api/v1/ext/channels/%s/ws", ch.Slug)}[connected],
		})
		if connected {
			healthCtx, hCancel := context.WithTimeout(ctx, 3*time.Second)
			hRes, hErr := s.hub.CheckHealth(healthCtx, ch.Slug)
			hCancel()
			if hErr != nil {
				res.Checks = append(res.Checks, ChannelDiagnosticCheck{
					Key:    "channel_health",
					OK:     false,
					Detail: fmt.Sprintf("channel.health RPC failed: %v", hErr),
				})
				res.OK = false
				res.Status = "unhealthy"
				res.Detail = fmt.Sprintf("Reverse WS connected, but channel.health failed: %v", hErr)
				return recordAndReturn(res)
			}
			res.Checks = append(res.Checks, ChannelDiagnosticCheck{
				Key:    "channel_health",
				OK:     hRes.OK,
				Detail: fmt.Sprintf("channel.health ok=%v slug=%s version=%s", hRes.OK, firstNonEmpty(hRes.Slug, ch.Slug), hRes.Version),
			})
			res.OK = hRes.OK
			if hRes.OK {
				res.Status = "connected"
				res.Detail = "Reverse WebSocket sidecar connected and healthy"
			} else {
				res.Status = "unhealthy"
				res.Detail = "Reverse WebSocket sidecar reported unhealthy"
			}
		} else {
			res.OK = false
			res.Status = "waiting_connection"
			res.Detail = fmt.Sprintf("Waiting for sidecar Reverse WS connection on /api/v1/ext/channels/%s/ws", ch.Slug)
		}
		return recordAndReturn(res)

	case TransportWebhook:
		urlValid := true
		urlDetail := "Endpoint URL syntax & SSRF policy valid"
		if endpoint := strings.TrimSpace(ch.PluginEndpointURL); endpoint != "" {
			if _, vErr := s.currentOutboundPolicy().ValidateURL(endpoint); vErr != nil {
				urlValid = false
				urlDetail = vErr.Error()
			}
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "endpoint_url",
			OK:     urlValid,
			Detail: urlDetail,
		})
		if !urlValid {
			res.OK = false
			res.Status = "invalid_config"
			res.Detail = urlDetail
			return recordAndReturn(res)
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "webhook_hmac",
			OK:     ch.HasWebhookSecret,
			Detail: map[bool]string{true: "HMAC signing secret configured", false: "Missing HMAC webhook_secret"}[ch.HasWebhookSecret],
		})
		if !ch.HasWebhookSecret {
			res.OK = false
			res.Status = "missing_secret"
			res.Detail = "HMAC webhook_secret is required to verify inbound events"
			return recordAndReturn(res)
		}
		res.OK = true
		res.Status = "ready"
		res.Detail = "Webhook endpoint & HMAC verification configured"
		return recordAndReturn(res)

	default:
		// Official builtin drivers: validate decrypted credentials schema + live supervised health
		if healthMap := s.BuiltinHealth(); len(healthMap) > 0 {
			if h, ok := healthMap[strings.ToLower(ch.Slug)]; ok {
				if h.State == "running" {
					res.OK = true
					res.Connected = true
					res.Status = "running"
					res.Detail = "Builtin driver running"
					res.Checks = append(res.Checks, ChannelDiagnosticCheck{
						Key:    "supervisor",
						OK:     true,
						Detail: "Supervised builtin driver active",
					})
					return recordAndReturn(res)
				}
				if h.State == "tripped" {
					res.OK = false
					res.Status = "tripped"
					res.Detail = firstNonEmpty(h.LastPanic, "Builtin driver circuit breaker tripped")
					res.Checks = append(res.Checks, ChannelDiagnosticCheck{
						Key:    "supervisor",
						OK:     false,
						Detail: res.Detail,
					})
					return recordAndReturn(res)
				}
			}
		}

		raw := sec.CredentialsRaw
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "credentials",
			OK:     len(raw) > 0,
			Detail: map[bool]string{true: "Encrypted credentials decrypted in memory", false: "No encrypted credentials configured"}[len(raw) > 0],
		})
		if len(raw) == 0 {
			res.OK = false
			res.Status = "missing_credentials"
			res.Detail = "No encrypted credentials configured for this builtin channel"
			return recordAndReturn(res)
		}
		var cfgErr error
		switch ch.Driver {
		case DriverFeishuLarkWS:
			var cfg FeishuConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				cfgErr = cfg.Validate()
			}
		case DriverWeComOpenWS, DriverWeComApp:
			var cfg WeComConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				// Backward compatibility if legacy UI stored app_id/app_secret
				if strings.TrimSpace(cfg.CorpID) == "" {
					if v, ok := sec.Credentials["app_id"].(string); ok {
						cfg.CorpID = strings.TrimSpace(v)
					}
				}
				if strings.TrimSpace(cfg.Secret) == "" {
					if v, ok := sec.Credentials["app_secret"].(string); ok {
						cfg.Secret = strings.TrimSpace(v)
					}
				}
				cfgErr = cfg.Validate()
			}
		case DriverEmailIMAPSMTP, DriverEmailOAuth2:
			var cfg EmailConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				if cfg.Driver == "" {
					cfg.Driver = ch.Driver
				}
				if strings.TrimSpace(cfg.Username) == "" {
					if v, ok := sec.Credentials["app_id"].(string); ok {
						cfg.Username = strings.TrimSpace(v)
					}
				}
				if strings.TrimSpace(cfg.Password) == "" {
					if v, ok := sec.Credentials["app_secret"].(string); ok {
						cfg.Password = strings.TrimSpace(v)
					}
				}
				cfgErr = cfg.Validate()
			}
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "schema",
			OK:     cfgErr == nil,
			Detail: func() string {
				if cfgErr != nil {
					return cfgErr.Error()
				}
				return "Driver configuration schema validated"
			}(),
		})
		if cfgErr != nil {
			res.OK = false
			res.Status = "invalid_config"
			res.Detail = cfgErr.Error()
			return recordAndReturn(res)
		}
		res.OK = true
		res.Status = "ready"
		res.Detail = "Builtin driver credentials validated"
		return recordAndReturn(res)
	}
}

func transportLabel(isBuiltin bool) string {
	if isBuiltin {
		return TransportBuiltin
	}
	return TransportReverseWS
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

	if norm := bridge.NormalizeAdapterRouteKey(channelHint); norm != "" {
		addCand("channel-" + norm)
		addCand(norm)
	}
	addCand(channelHint)
	if norm := bridge.NormalizeAdapterRouteKey(sourceDriver); norm != "" {
		addCand("channel-" + norm)
		addCand(norm)
	}
	addCand(slug)

	for _, c := range candidates {
		if ch, err := s.store.FindBySlugAnyOrg(ctx, c); err == nil {
			return ch.OrgID, ch.ID
		}
	}
	return "", ""
}
