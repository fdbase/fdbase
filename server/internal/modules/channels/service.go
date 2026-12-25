package channels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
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
