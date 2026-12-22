package channels

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	ErrDriverConfigInvalid = errors.New("channels: invalid builtin driver configuration")
	ErrDriverNotStarted    = errors.New("channels: builtin driver is not started")
	ErrDriverLeaderLost    = errors.New("channels: wecom openws leader lock not acquired")
)

// DriverEvent is the canonical inbound event emitted by any of the 3 official builtin drivers
// (Feishu LarkWS, WeCom OpenWS, Email IMAP/OAuth2) to the unified channels.Service.
type DriverEvent struct {
	Driver            string
	DeliveryID        string
	Type              string // "inbound_message" | "card_action"
	SpaceSlug         string
	ExternalThreadKey string
	ExternalMessageID string
	SenderHandle      string
	SenderName        string
	IsGroup           bool
	GroupSpaceID      string
	ContentMarkdown   string
	Attachments       []bridge.InboundAttachment
	CardID            string
	ActionID          string
	CallbackToken     string
	Note              string
	OccurredAt        time.Time
}

// DriverHealth reports runtime state and panic circuit-breaker telemetry for a builtin driver.
type DriverHealth struct {
	Driver     string    `json:"driver"`
	State      string    `json:"state"` // "stopped" | "running" | "standby" | "tripped"
	IsLeader   bool      `json:"is_leader,omitempty"`
	PanicCount int64     `json:"panic_count,omitempty"`
	LastPanic  string    `json:"last_panic,omitempty"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// BuiltinDriver is the unified contract implemented by the 3 official in-process kernel channel drivers.
// Each runs in its own isolated goroutine wrapped by a recover() circuit breaker (zero extra containers).
type BuiltinDriver interface {
	DriverName() string
	Capability() bridge.CardCapability
	Start(ctx context.Context, onEvent func(context.Context, DriverEvent)) error
	Stop(ctx context.Context) error
	SendCard(ctx context.Context, threadKey string, card *extsdk.AbstractCardIR) (externalMsgID string, err error)
	UpdateCard(ctx context.Context, threadKey, externalMsgID string, card *extsdk.AbstractCardIR) error
	Health() DriverHealth
}

// SupervisedDriver wraps a BuiltinDriver in an independent goroutine with recover() panic isolation
// so a fault in any single channel adapter can never crash fdbased.
type SupervisedDriver struct {
	slug   string
	driver BuiltinDriver

	mu         sync.Mutex
	running    bool
	cancel     context.CancelFunc
	done       chan struct{}
	panicCount atomic.Int64
	lastPanic  string
	lastErr    error
}

// NewSupervisedDriver wraps drv with panic recovery and lifecycle controls.
func NewSupervisedDriver(slug string, drv BuiltinDriver) *SupervisedDriver {
	return &SupervisedDriver{
		slug:   slug,
		driver: drv,
	}
}

// Start launches the underlying driver inside an isolated goroutine with recover() circuit-breaking.
func (s *SupervisedDriver) Start(ctx context.Context, onEvent func(context.Context, DriverEvent)) error {
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return nil
	}
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	s.running = true
	s.cancel = cancel
	s.done = done
	s.mu.Unlock()

	safeCallback := func(cbCtx context.Context, ev DriverEvent) {
		defer func() {
			if r := recover(); r != nil {
				s.recordPanic(fmt.Sprintf("callback panic: %v", r))
			}
		}()
		if onEvent != nil {
			onEvent(cbCtx, ev)
		}
	}

	go func() {
		defer close(done)
		defer func() {
			if r := recover(); r != nil {
				s.recordPanic(fmt.Sprintf("driver start panic: %v", r))
			}
			s.mu.Lock()
			s.running = false
			s.mu.Unlock()
		}()

		if err := s.driver.Start(runCtx, safeCallback); err != nil && !errors.Is(err, context.Canceled) {
			s.mu.Lock()
			s.lastErr = err
			s.mu.Unlock()
		}
	}()

	return nil
}

// Stop cancels the driver goroutine and invokes the driver's Stop hook.
func (s *SupervisedDriver) Stop(ctx context.Context) error {
	s.mu.Lock()
	cancel := s.cancel
	done := s.done
	s.cancel = nil
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	stopErr := s.driver.Stop(ctx)
	if done != nil {
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return stopErr
}

// Driver returns the underlying BuiltinDriver.
func (s *SupervisedDriver) Driver() BuiltinDriver {
	return s.driver
}

// Health returns combined driver + supervisor circuit-breaker telemetry.
func (s *SupervisedDriver) Health() DriverHealth {
	h := s.driver.Health()
	h.PanicCount = s.panicCount.Load()
	s.mu.Lock()
	h.LastPanic = s.lastPanic
	if h.PanicCount > 0 && !s.running {
		h.State = "tripped"
	}
	s.mu.Unlock()
	if h.UpdatedAt.IsZero() {
		h.UpdatedAt = time.Now().UTC()
	}
	return h
}

func (s *SupervisedDriver) recordPanic(msg string) {
	s.panicCount.Add(1)
	s.mu.Lock()
	s.lastPanic = msg
	s.mu.Unlock()
}

// ============================================================================
// 1. Feishu Builtin Driver (feishu_larkws)
// ============================================================================

// FeishuConfig configures the official builtin Feishu/Lark WebSocket driver.
type FeishuConfig struct {
	AppID             string `json:"app_id"`
	AppSecret         string `json:"app_secret"`
	VerificationToken string `json:"verification_token,omitempty"`
	EncryptKey        string `json:"encrypt_key,omitempty"`
	APIBaseURL        string `json:"api_base_url,omitempty"` // default: https://open.feishu.cn/open-apis
	DefaultReceiveID  string `json:"default_receive_id,omitempty"`
}

// Validate checks required Feishu credentials.
func (c FeishuConfig) Validate() error {
	if strings.TrimSpace(c.AppID) == "" || strings.TrimSpace(c.AppSecret) == "" {
		return fmt.Errorf("%w: feishu_larkws requires app_id and app_secret", ErrDriverConfigInvalid)
	}
	return nil
}

// FeishuTransport abstracts Feishu OpenAPI / LarkWS transport so production HTTP/WS and offline
// mock tests share identical card rendering and event parsing paths.
type FeishuTransport interface {
	Connect(ctx context.Context, onRawEvent func(ctx context.Context, raw []byte)) error
	SendInteractiveCard(ctx context.Context, receiveID string, cardJSON json.RawMessage) (messageID string, err error)
	PatchInteractiveCard(ctx context.Context, messageID string, cardJSON json.RawMessage) error
}

// HTTPFeishuTransport is the real Feishu OpenAPI HTTP client used when no custom mock transport is injected.
type HTTPFeishuTransport struct {
	cfg        FeishuConfig
	httpClient *http.Client
}

// NewHTTPFeishuTransport creates a real Feishu OpenAPI client using cfg.
func NewHTTPFeishuTransport(cfg FeishuConfig, client *http.Client) *HTTPFeishuTransport {
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = "https://open.feishu.cn/open-apis"
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	return &HTTPFeishuTransport{cfg: cfg, httpClient: client}
}

func (t *HTTPFeishuTransport) Connect(ctx context.Context, _ func(ctx context.Context, raw []byte)) error {
	// Long-connection stream waits until canceled when using HTTP callback/outbound-only mode.
	<-ctx.Done()
	return ctx.Err()
}

func (t *HTTPFeishuTransport) tenantAccessToken(ctx context.Context) (string, error) {
	body, _ := json.Marshal(map[string]string{
		"app_id":     t.cfg.AppID,
		"app_secret": t.cfg.AppSecret,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.cfg.APIBaseURL, "/")+"/auth/v3/tenant_access_token/internal", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var out struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", err
	}
	if out.Code != 0 || out.TenantAccessToken == "" {
		return "", fmt.Errorf("feishu auth failed: code=%d msg=%s", out.Code, out.Msg)
	}
	return out.TenantAccessToken, nil
}

func (t *HTTPFeishuTransport) SendInteractiveCard(ctx context.Context, receiveID string, cardJSON json.RawMessage) (string, error) {
	token, err := t.tenantAccessToken(ctx)
	if err != nil {
		return "", err
	}
	receiveIDType := "chat_id"
	if strings.HasPrefix(receiveID, "ou_") {
		receiveIDType = "open_id"
	}
	payload, _ := json.Marshal(map[string]any{
		"receive_id": receiveID,
		"msg_type":   "interactive",
		"content":    string(cardJSON),
	})
	endpoint := strings.TrimRight(t.cfg.APIBaseURL, "/") + "/im/v1/messages?receive_id_type=" + receiveIDType
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			MessageID string `json:"message_id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", err
	}
	if out.Code != 0 {
		return "", fmt.Errorf("feishu send card failed: code=%d msg=%s", out.Code, out.Msg)
	}
	return out.Data.MessageID, nil
}

func (t *HTTPFeishuTransport) PatchInteractiveCard(ctx context.Context, messageID string, cardJSON json.RawMessage) error {
	token, err := t.tenantAccessToken(ctx)
	if err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]any{
		"content": string(cardJSON),
	})
	endpoint := strings.TrimRight(t.cfg.APIBaseURL, "/") + "/im/v1/messages/" + messageID
	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("feishu patch card failed: status=%d", resp.StatusCode)
	}
	return nil
}

// FeishuLarkWSDriver implements BuiltinDriver for Feishu/Lark interactive cards & event callbacks.
type FeishuLarkWSDriver struct {
	cfg       FeishuConfig
	transport FeishuTransport

	mu        sync.RWMutex
	state     string
	updatedAt time.Time
}

// NewFeishuLarkWSDriver constructs a Feishu builtin driver with an optional custom transport.
func NewFeishuLarkWSDriver(cfg FeishuConfig, transport FeishuTransport) (*FeishuLarkWSDriver, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if transport == nil {
		transport = NewHTTPFeishuTransport(cfg, nil)
	}
	return &FeishuLarkWSDriver{
		cfg:       cfg,
		transport: transport,
		state:     "stopped",
		updatedAt: time.Now().UTC(),
	}, nil
}

func (d *FeishuLarkWSDriver) DriverName() string { return DriverFeishuLarkWS }

func (d *FeishuLarkWSDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{
		Tier:                  bridge.TierNativeCard,
		Dialect:               bridge.DialectFeishu,
		SupportsNativeCard:    true,
		SupportsInlineButtons: true,
		SupportsUpdate:        true,
		MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
	}
}

func (d *FeishuLarkWSDriver) Start(ctx context.Context, onEvent func(context.Context, DriverEvent)) error {
	d.setState("running")
	defer d.setState("stopped")
	return d.transport.Connect(ctx, func(evCtx context.Context, raw []byte) {
		ev, err := ParseFeishuEvent(raw)
		if err == nil && onEvent != nil {
			onEvent(evCtx, ev)
		}
	})
}

func (d *FeishuLarkWSDriver) Stop(_ context.Context) error {
	d.setState("stopped")
	return nil
}

func (d *FeishuLarkWSDriver) SendCard(ctx context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	rendered, err := bridge.RenderCard(card, d.Capability())
	if err != nil {
		return "", err
	}
	target := strings.TrimSpace(threadKey)
	if target == "" {
		target = d.cfg.DefaultReceiveID
	}
	if target == "" {
		return "", fmt.Errorf("%w: feishu receive_id / threadKey is required", ErrInvalidInput)
	}
	return d.transport.SendInteractiveCard(ctx, target, rendered.NativePayload)
}

func (d *FeishuLarkWSDriver) UpdateCard(ctx context.Context, _, externalMsgID string, card *extsdk.AbstractCardIR) error {
	rendered, err := bridge.RenderCard(card, d.Capability())
	if err != nil {
		return err
	}
	return d.transport.PatchInteractiveCard(ctx, externalMsgID, rendered.NativePayload)
}

func (d *FeishuLarkWSDriver) Health() DriverHealth {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return DriverHealth{
		Driver:    d.DriverName(),
		State:     d.state,
		UpdatedAt: d.updatedAt,
	}
}

func (d *FeishuLarkWSDriver) setState(state string) {
	d.mu.Lock()
	d.state = state
	d.updatedAt = time.Now().UTC()
	d.mu.Unlock()
}

// ParseFeishuEvent decodes Feishu v2.0 event callbacks (`im.message.receive_v1` and `card.action.trigger`)
// into a normalized DriverEvent.
func ParseFeishuEvent(raw []byte) (DriverEvent, error) {
	var env struct {
		Header struct {
			EventID   string `json:"event_id"`
			EventType string `json:"event_type"`
		} `json:"header"`
		Event json.RawMessage `json:"event"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return DriverEvent{}, fmt.Errorf("feishu: unmarshal event envelope: %w", err)
	}

	switch env.Header.EventType {
	case "card.action.trigger":
		var payload struct {
			Operator struct {
				OpenID string `json:"open_id"`
			} `json:"operator"`
			Action struct {
				Value map[string]string `json:"value"`
			} `json:"action"`
			Context struct {
				OpenMessageID string `json:"open_message_id"`
				OpenChatID    string `json:"open_chat_id"`
			} `json:"context"`
		}
		if err := json.Unmarshal(env.Event, &payload); err != nil {
			return DriverEvent{}, fmt.Errorf("feishu: unmarshal card.action.trigger: %w", err)
		}
		return DriverEvent{
			Driver:            DriverFeishuLarkWS,
			DeliveryID:        env.Header.EventID,
			Type:              bridge.FrameCardAction,
			ExternalThreadKey: payload.Context.OpenChatID,
			ExternalMessageID: payload.Context.OpenMessageID,
			SenderHandle:      payload.Operator.OpenID,
			CardID:            payload.Action.Value["card_id"],
			ActionID:          payload.Action.Value["action_id"],
			CallbackToken:     payload.Action.Value["callback_token"],
			OccurredAt:        time.Now().UTC(),
		}, nil

	case "im.message.receive_v1":
		var payload struct {
			Sender struct {
				SenderID struct {
					OpenID string `json:"open_id"`
				} `json:"sender_id"`
			} `json:"sender"`
			Message struct {
				MessageID   string `json:"message_id"`
				ChatID      string `json:"chat_id"`
				ChatType    string `json:"chat_type"`
				MessageType string `json:"message_type"`
				Content     string `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal(env.Event, &payload); err != nil {
			return DriverEvent{}, fmt.Errorf("feishu: unmarshal im.message.receive_v1: %w", err)
		}
		text := payload.Message.Content
		var textObj struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal([]byte(payload.Message.Content), &textObj); err == nil && textObj.Text != "" {
			text = textObj.Text
		}
		return DriverEvent{
			Driver:            DriverFeishuLarkWS,
			DeliveryID:        env.Header.EventID,
			Type:              bridge.FrameInboundMessage,
			ExternalThreadKey: payload.Message.ChatID,
			ExternalMessageID: payload.Message.MessageID,
			SenderHandle:      payload.Sender.SenderID.OpenID,
			IsGroup:           payload.Message.ChatType == "group",
			ContentMarkdown:   text,
			OccurredAt:        time.Now().UTC(),
		}, nil

	default:
		return DriverEvent{}, fmt.Errorf("feishu: unsupported event_type %q", env.Header.EventType)
	}
}

// ============================================================================
// 2. WeCom Builtin Driver (wecom_openws) with Single-Active PG Advisory Lock
// ============================================================================

// WeComConfig configures the official builtin Enterprise WeChat OpenWS driver.
type WeComConfig struct {
	CorpID         string `json:"corp_id"`
	AgentID        string `json:"agent_id"`
	Secret         string `json:"secret"`
	Token          string `json:"token,omitempty"`
	EncodingAESKey string `json:"encoding_aes_key,omitempty"`
	APIBaseURL     string `json:"api_base_url,omitempty"`
	LockKey        string `json:"lock_key,omitempty"` // default: "im:wecom:openws:" + corp_id
	DefaultTarget  string `json:"default_target,omitempty"`
}

// Validate verifies required WeCom credentials.
func (c WeComConfig) Validate() error {
	if strings.TrimSpace(c.CorpID) == "" || strings.TrimSpace(c.Secret) == "" {
		return fmt.Errorf("%w: wecom_openws requires corp_id and secret", ErrDriverConfigInvalid)
	}
	return nil
}

// EffectiveLockKey returns the single-active advisory lock key used with drivers.Locker.
func (c WeComConfig) EffectiveLockKey() string {
	if strings.TrimSpace(c.LockKey) != "" {
		return strings.TrimSpace(c.LockKey)
	}
	return "im:wecom:openws:" + strings.TrimSpace(c.CorpID)
}

// WeComTransport abstracts WeCom OpenWS connection & template_card APIs.
type WeComTransport interface {
	Connect(ctx context.Context, onRawEvent func(ctx context.Context, raw []byte)) error
	SendTemplateCard(ctx context.Context, target string, cardJSON json.RawMessage) (msgID string, err error)
	UpdateTemplateCard(ctx context.Context, msgID string, cardJSON json.RawMessage) error
}

// WeComOpenWSDriver implements BuiltinDriver for Enterprise WeChat with mandatory
// single-active leader election via drivers.Locker (PGAdvisoryLocker / MemoryLocker).
type WeComOpenWSDriver struct {
	cfg       WeComConfig
	locker    drivers.Locker
	transport WeComTransport

	mu        sync.RWMutex
	lease     drivers.LockLease
	state     string
	updatedAt time.Time
}

// NewWeComOpenWSDriver creates a WeCom OpenWS builtin driver using locker for single-active HA.
func NewWeComOpenWSDriver(cfg WeComConfig, locker drivers.Locker, transport WeComTransport) (*WeComOpenWSDriver, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if locker == nil {
		locker = drivers.NewMemoryLocker()
	}
	return &WeComOpenWSDriver{
		cfg:       cfg,
		locker:    locker,
		transport: transport,
		state:     "stopped",
		updatedAt: time.Now().UTC(),
	}, nil
}

func (d *WeComOpenWSDriver) DriverName() string { return DriverWeComOpenWS }

func (d *WeComOpenWSDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{
		Tier:                  bridge.TierNativeCard,
		Dialect:               bridge.DialectWeCom,
		SupportsNativeCard:    true,
		SupportsInlineButtons: true,
		SupportsUpdate:        true,
		MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
	}
}

// IsLeader reports whether this instance currently holds the single-active advisory lock.
func (d *WeComOpenWSDriver) IsLeader() bool {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.lease != nil
}

// Start acquires the single-active drivers.Locker lease before establishing the WeCom OpenWS session.
// If another node already holds the lease, Start returns ErrDriverLeaderLost (standby) without duplicate connection.
func (d *WeComOpenWSDriver) Start(ctx context.Context, onEvent func(context.Context, DriverEvent)) error {
	lease, acquired, err := d.locker.TryLock(ctx, d.cfg.EffectiveLockKey())
	if err != nil {
		return fmt.Errorf("wecom_openws: acquire leader lock: %w", err)
	}
	if !acquired {
		d.mu.Lock()
		d.state = "standby"
		d.updatedAt = time.Now().UTC()
		d.mu.Unlock()
		return ErrDriverLeaderLost
	}

	d.mu.Lock()
	d.lease = lease
	d.state = "running"
	d.updatedAt = time.Now().UTC()
	d.mu.Unlock()

	defer func() {
		d.releaseLease()
		d.mu.Lock()
		d.state = "stopped"
		d.updatedAt = time.Now().UTC()
		d.mu.Unlock()
	}()

	if d.transport == nil {
		<-ctx.Done()
		return ctx.Err()
	}

	return d.transport.Connect(ctx, func(evCtx context.Context, raw []byte) {
		ev, err := ParseWeComEvent(raw)
		if err == nil && onEvent != nil {
			onEvent(evCtx, ev)
		}
	})
}

func (d *WeComOpenWSDriver) Stop(_ context.Context) error {
	d.releaseLease()
	d.mu.Lock()
	d.state = "stopped"
	d.updatedAt = time.Now().UTC()
	d.mu.Unlock()
	return nil
}

func (d *WeComOpenWSDriver) releaseLease() {
	d.mu.Lock()
	lease := d.lease
	d.lease = nil
	d.mu.Unlock()
	if lease != nil {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = lease.Unlock(unlockCtx)
		cancel()
	}
}

func (d *WeComOpenWSDriver) SendCard(ctx context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	rendered, err := bridge.RenderCard(card, d.Capability())
	if err != nil {
		return "", err
	}
	if d.transport == nil {
		return "", fmt.Errorf("%w: wecom transport not configured", ErrDriverNotStarted)
	}
	target := strings.TrimSpace(threadKey)
	if target == "" {
		target = d.cfg.DefaultTarget
	}
	return d.transport.SendTemplateCard(ctx, target, rendered.NativePayload)
}

func (d *WeComOpenWSDriver) UpdateCard(ctx context.Context, _, externalMsgID string, card *extsdk.AbstractCardIR) error {
	rendered, err := bridge.RenderCard(card, d.Capability())
	if err != nil {
		return err
	}
	if d.transport == nil {
		return fmt.Errorf("%w: wecom transport not configured", ErrDriverNotStarted)
	}
	return d.transport.UpdateTemplateCard(ctx, externalMsgID, rendered.NativePayload)
}

func (d *WeComOpenWSDriver) Health() DriverHealth {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return DriverHealth{
		Driver:    d.DriverName(),
		State:     d.state,
		IsLeader:  d.lease != nil,
		UpdatedAt: d.updatedAt,
	}
}

// ParseWeComEvent converts a WeCom OpenWS JSON callback payload (text message or template_card_event)
// into a canonical DriverEvent.
func ParseWeComEvent(raw []byte) (DriverEvent, error) {
	var msg struct {
		MsgID      string `json:"msgid"`
		MsgType    string `json:"msgtype"`
		Event      string `json:"event"`
		EventKey   string `json:"event_key"`
		TaskID     string `json:"task_id"`
		FromUser   string `json:"from_user"`
		ChatID     string `json:"chat_id"`
		Content    string `json:"content"`
		ResponseID string `json:"response_code"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return DriverEvent{}, fmt.Errorf("wecom: unmarshal event: %w", err)
	}

	threadKey := strings.TrimSpace(msg.ChatID)
	isGroup := threadKey != ""
	if threadKey == "" {
		threadKey = strings.TrimSpace(msg.FromUser)
	}

	if msg.MsgType == "event" && (msg.Event == "template_card_event" || msg.EventKey != "") {
		return DriverEvent{
			Driver:            DriverWeComOpenWS,
			DeliveryID:        firstNonEmpty(msg.MsgID, msg.ResponseID, msg.TaskID+":"+msg.EventKey),
			Type:              bridge.FrameCardAction,
			ExternalThreadKey: threadKey,
			ExternalMessageID: firstNonEmpty(msg.ResponseID, msg.TaskID),
			SenderHandle:      msg.FromUser,
			IsGroup:           isGroup,
			CardID:            msg.TaskID,
			CallbackToken:     msg.EventKey,
			OccurredAt:        time.Now().UTC(),
		}, nil
	}

	return DriverEvent{
		Driver:            DriverWeComOpenWS,
		DeliveryID:        msg.MsgID,
		Type:              bridge.FrameInboundMessage,
		ExternalThreadKey: threadKey,
		ExternalMessageID: msg.MsgID,
		SenderHandle:      msg.FromUser,
		IsGroup:           isGroup,
		ContentMarkdown:   msg.Content,
		OccurredAt:        time.Now().UTC(),
	}, nil
}

// ============================================================================
// 3. Enterprise Email Builtin Driver (email_imap_smtp / email_oauth2)
// ============================================================================

// EmailConfig configures generic IMAP/SMTP or Gmail/Microsoft 365 XOAUTH2 enterprise email channels.
type EmailConfig struct {
	Driver            string        `json:"driver,omitempty"` // "email_imap_smtp" | "email_oauth2"
	ProviderPreset    string        `json:"provider_preset,omitempty"` // "generic" | "gmail" | "microsoft365"
	IMAPHost          string        `json:"imap_host"`
	IMAPPort          int           `json:"imap_port"`
	SMTPHost          string        `json:"smtp_host"`
	SMTPPort          int           `json:"smtp_port"`
	Username          string        `json:"username"`
	Password          string        `json:"password,omitempty"`
	OAuthClientID     string        `json:"oauth_client_id,omitempty"`
	OAuthClientSecret string        `json:"oauth_client_secret,omitempty"`
	OAuthRefreshToken string        `json:"oauth_refresh_token,omitempty"`
	OAuthAccessToken  string        `json:"oauth_access_token,omitempty"`
	FromAddress       string        `json:"from_address,omitempty"`
	DefaultRecipient  string        `json:"default_recipient,omitempty"`
	TargetSpaceSlug   string        `json:"target_space_slug,omitempty"`
	PollInterval      time.Duration `json:"poll_interval,omitempty"`
	PWABaseURL        string        `json:"pwa_base_url,omitempty"`
	PWASignSecret     string        `json:"-"`
}

// ApplyPresets fills standard Gmail / Microsoft 365 IMAP & SMTP endpoints when omitted.
func (c *EmailConfig) ApplyPresets() {
	switch strings.ToLower(strings.TrimSpace(c.ProviderPreset)) {
	case "gmail", "google":
		if c.IMAPHost == "" {
			c.IMAPHost = "imap.gmail.com"
		}
		if c.IMAPPort == 0 {
			c.IMAPPort = 993
		}
		if c.SMTPHost == "" {
			c.SMTPHost = "smtp.gmail.com"
		}
		if c.SMTPPort == 0 {
			c.SMTPPort = 587
		}
		if c.Driver == "" {
			c.Driver = DriverEmailOAuth2
		}
	case "microsoft365", "m365", "outlook":
		if c.IMAPHost == "" {
			c.IMAPHost = "outlook.office365.com"
		}
		if c.IMAPPort == 0 {
			c.IMAPPort = 993
		}
		if c.SMTPHost == "" {
			c.SMTPHost = "smtp.office365.com"
		}
		if c.SMTPPort == 0 {
			c.SMTPPort = 587
		}
		if c.Driver == "" {
			c.Driver = DriverEmailOAuth2
		}
	default:
		if c.Driver == "" {
			c.Driver = DriverEmailIMAPSMTP
		}
		if c.IMAPPort == 0 {
			c.IMAPPort = 993
		}
		if c.SMTPPort == 0 {
			c.SMTPPort = 587
		}
	}
	if strings.TrimSpace(c.FromAddress) == "" {
		c.FromAddress = strings.TrimSpace(c.Username)
	}
	if c.PollInterval <= 0 {
		c.PollInterval = 30 * time.Second
	}
}

// Validate enforces strict configuration invariants for IMAP/SMTP password auth vs Gmail/M365 XOAUTH2.
func (c EmailConfig) Validate() error {
	c.ApplyPresets()
	if strings.TrimSpace(c.Username) == "" {
		return fmt.Errorf("%w: email username is required", ErrDriverConfigInvalid)
	}
	if strings.TrimSpace(c.IMAPHost) == "" || strings.TrimSpace(c.SMTPHost) == "" {
		return fmt.Errorf("%w: imap_host and smtp_host are required", ErrDriverConfigInvalid)
	}
	if c.IMAPPort <= 0 || c.IMAPPort > 65535 || c.SMTPPort <= 0 || c.SMTPPort > 65535 {
		return fmt.Errorf("%w: invalid imap_port or smtp_port", ErrDriverConfigInvalid)
	}
	switch c.Driver {
	case DriverEmailIMAPSMTP:
		if strings.TrimSpace(c.Password) == "" {
			return fmt.Errorf("%w: email_imap_smtp requires password", ErrDriverConfigInvalid)
		}
	case DriverEmailOAuth2:
		hasRefresh := strings.TrimSpace(c.OAuthClientID) != "" && strings.TrimSpace(c.OAuthRefreshToken) != ""
		hasAccess := strings.TrimSpace(c.OAuthAccessToken) != ""
		if !hasRefresh && !hasAccess {
			return fmt.Errorf("%w: email_oauth2 requires (oauth_client_id + oauth_refresh_token) or oauth_access_token", ErrDriverConfigInvalid)
		}
	default:
		return fmt.Errorf("%w: unsupported email driver %q", ErrDriverConfigInvalid, c.Driver)
	}
	return nil
}

// BuildXOAUTH2String constructs the RFC 7628 / Google / Microsoft 365 SASL XOAUTH2 initial response
// string ("user=<user>\x01auth=Bearer <token>\x01\x01") encoded as base64.
func BuildXOAUTH2String(user, accessToken string) string {
	raw := fmt.Sprintf("user=%s\x01auth=Bearer %s\x01\x01", strings.TrimSpace(user), strings.TrimSpace(accessToken))
	return base64.StdEncoding.EncodeToString([]byte(raw))
}

// ParsedEmail is the structured result of parsing a raw RFC 5322 / MIME inbound email.
type ParsedEmail struct {
	MessageID   string
	InReplyTo   string
	ThreadKey   string
	FromAddress string
	FromName    string
	To          string
	Subject     string
	TextBody    string
	HTMLBody    string
	SentAt      time.Time
	Attachments []bridge.InboundAttachment
}

// ParseRawEmail parses an RFC 5322 email (single-part or MIME multipart/mixed / multipart/alternative)
// extracting headers, plain/HTML text, and attachments for seamless Space VFS ingestion.
func ParseRawEmail(raw []byte) (ParsedEmail, error) {
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return ParsedEmail{}, fmt.Errorf("email: parse RFC5322 message: %w", err)
	}

	out := ParsedEmail{
		MessageID: strings.Trim(strings.TrimSpace(msg.Header.Get("Message-ID")), "<>"),
		InReplyTo: strings.Trim(strings.TrimSpace(msg.Header.Get("In-Reply-To")), "<>"),
		To:        strings.TrimSpace(msg.Header.Get("To")),
		Subject:   decodeMIMEHeader(msg.Header.Get("Subject")),
	}
	if fromRaw := strings.TrimSpace(msg.Header.Get("From")); fromRaw != "" {
		if addr, err := mail.ParseAddress(fromRaw); err == nil {
			out.FromAddress = addr.Address
			out.FromName = decodeMIMEHeader(addr.Name)
		} else {
			out.FromAddress = fromRaw
		}
	}
	if dateStr := strings.TrimSpace(msg.Header.Get("Date")); dateStr != "" {
		if t, err := mail.ParseDate(dateStr); err == nil {
			out.SentAt = t.UTC()
		}
	}
	if out.SentAt.IsZero() {
		out.SentAt = time.Now().UTC()
	}

	// Thread key links replies to the root email thread.
	refs := strings.Fields(msg.Header.Get("References"))
	switch {
	case len(refs) > 0:
		out.ThreadKey = strings.Trim(refs[0], "<>")
	case out.InReplyTo != "":
		out.ThreadKey = out.InReplyTo
	case out.MessageID != "":
		out.ThreadKey = out.MessageID
	default:
		out.ThreadKey = out.FromAddress + ":" + out.Subject
	}

	contentType := msg.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "text/plain; charset=utf-8"
	}
	if err := parseMIMEBody(contentType, msg.Header.Get("Content-Transfer-Encoding"), msg.Body, &out); err != nil {
		return ParsedEmail{}, err
	}
	return out, nil
}

func parseMIMEBody(contentType, transferEncoding string, r io.Reader, out *ParsedEmail) error {
	mediaType, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		data, readErr := io.ReadAll(r)
		if readErr != nil {
			return readErr
		}
		out.TextBody = strings.TrimSpace(string(decodeTransferBytes(transferEncoding, data)))
		return nil
	}

	if strings.HasPrefix(mediaType, "multipart/") {
		boundary := params["boundary"]
		if boundary == "" {
			return errors.New("email: multipart missing boundary")
		}
		mr := multipart.NewReader(r, boundary)
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return fmt.Errorf("email: read multipart: %w", err)
			}
			partCT := part.Header.Get("Content-Type")
			if partCT == "" {
				partCT = "text/plain"
			}
			partEnc := part.Header.Get("Content-Transfer-Encoding")
			disp := part.Header.Get("Content-Disposition")
			fileName := part.FileName()
			if fileName != "" || strings.HasPrefix(strings.ToLower(disp), "attachment") {
				rawBytes, readErr := io.ReadAll(part)
				_ = part.Close()
				if readErr != nil {
					return readErr
				}
				decoded := decodeTransferBytes(partEnc, rawBytes)
				if fileName == "" {
					fileName = "attachment.bin"
				}
				pMedia, _, _ := mime.ParseMediaType(partCT)
				out.Attachments = append(out.Attachments, bridge.InboundAttachment{
					FileName:      decodeMIMEHeader(fileName),
					MimeType:      pMedia,
					ContentBase64: base64.StdEncoding.EncodeToString(decoded),
					SizeBytes:     int64(len(decoded)),
				})
				continue
			}
			if err := parseMIMEBody(partCT, partEnc, part, out); err != nil {
				_ = part.Close()
				return err
			}
			_ = part.Close()
		}
		return nil
	}

	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	decoded := decodeTransferBytes(transferEncoding, data)
	switch mediaType {
	case "text/plain":
		if out.TextBody == "" {
			out.TextBody = strings.TrimSpace(string(decoded))
		}
	case "text/html":
		if out.HTMLBody == "" {
			out.HTMLBody = strings.TrimSpace(string(decoded))
		}
	default:
		name := params["name"]
		if name == "" {
			name = "attachment.bin"
		}
		out.Attachments = append(out.Attachments, bridge.InboundAttachment{
			FileName:      decodeMIMEHeader(name),
			MimeType:      mediaType,
			ContentBase64: base64.StdEncoding.EncodeToString(decoded),
			SizeBytes:     int64(len(decoded)),
		})
	}
	return nil
}

func decodeTransferBytes(encoding string, data []byte) []byte {
	if strings.EqualFold(strings.TrimSpace(encoding), "base64") {
		cleaned := strings.ReplaceAll(strings.ReplaceAll(string(data), "\r", ""), "\n", "")
		if dec, err := base64.StdEncoding.DecodeString(strings.TrimSpace(cleaned)); err == nil {
			return dec
		}
	}
	return data
}

func decodeMIMEHeader(raw string) string {
	dec := new(mime.WordDecoder)
	if decoded, err := dec.DecodeHeader(raw); err == nil {
		return strings.TrimSpace(decoded)
	}
	return strings.TrimSpace(raw)
}

// RenderEmailApproval renders an AbstractCardIR into email subject, plaintext body (with /批准 /驳回
// reply commands + signed PWA link via TierPlaintextCommand), and clean HTML approval card body.
func RenderEmailApproval(card *extsdk.AbstractCardIR, cap bridge.CardCapability) (subject, plainBody, htmlBody string, err error) {
	cap.Tier = bridge.TierPlaintextCommand
	rendered, err := bridge.RenderCard(card, cap)
	if err != nil {
		return "", "", "", err
	}
	subject = "[FDBase Approval] " + card.Title
	plainBody = rendered.Text

	var hb strings.Builder
	hb.WriteString(`<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111;line-height:1.6;">`)
	hb.WriteString(`<div style="max-width:600px;margin:0 auto;border:1px solid #e5e5e5;border-radius:12px;padding:24px;">`)
	hb.WriteString(`<h2 style="margin:0 0 12px 0;font-size:18px;">` + html.EscapeString(card.Title) + `</h2>`)
	if strings.TrimSpace(card.Summary) != "" {
		hb.WriteString(`<p style="margin:0 0 16px 0;color:#444;">` + html.EscapeString(card.Summary) + `</p>`)
	}
	for _, sec := range card.Sections {
		if sec.Heading != "" {
			hb.WriteString(`<h3 style="margin:16px 0 8px 0;font-size:14px;color:#333;">` + html.EscapeString(sec.Heading) + `</h3>`)
		}
		if len(sec.Fields) > 0 {
			hb.WriteString(`<table style="width:100%;border-collapse:collapse;font-size:13px;">`)
			for k, v := range sec.Fields {
				hb.WriteString(`<tr><td style="padding:4px 8px 4px 0;color:#666;white-space:nowrap;">` + html.EscapeString(k) + `</td><td style="padding:4px 0;font-weight:500;">` + html.EscapeString(v) + `</td></tr>`)
			}
			hb.WriteString(`</table>`)
		}
	}
	if len(rendered.Commands) > 0 {
		hb.WriteString(`<div style="margin-top:16px;padding:12px;background:#f7f7f5;border-radius:8px;font-size:13px;">`)
		hb.WriteString(`<strong>Reply command / 邮件回复口令：</strong><br/><code>` + html.EscapeString(strings.Join(rendered.Commands, "  |  ")) + `</code>`)
		hb.WriteString(`</div>`)
	}
	if rendered.SignedPWAURL != "" {
		hb.WriteString(`<p style="margin-top:20px;"><a href="` + html.EscapeString(rendered.SignedPWAURL) + `" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Open Approval in FDBase PWA</a></p>`)
	}
	hb.WriteString(`</div></body></html>`)
	return subject, plainBody, hb.String(), nil
}

// EmailTransport abstracts IMAP polling and SMTP sending for EmailDriver.
type EmailTransport interface {
	FetchUnread(ctx context.Context) ([][]byte, error)
	SendMail(ctx context.Context, to, subject, plainBody, htmlBody string) (messageID string, err error)
}

// EmailDriver implements BuiltinDriver for enterprise IMAP/SMTP and Gmail/M365 XOAUTH2 channels.
type EmailDriver struct {
	cfg       EmailConfig
	transport EmailTransport

	mu        sync.RWMutex
	state     string
	updatedAt time.Time
}

// NewEmailDriver validates cfg and constructs an EmailDriver.
func NewEmailDriver(cfg EmailConfig, transport EmailTransport) (*EmailDriver, error) {
	cfg.ApplyPresets()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &EmailDriver{
		cfg:       cfg,
		transport: transport,
		state:     "stopped",
		updatedAt: time.Now().UTC(),
	}, nil
}

func (d *EmailDriver) DriverName() string { return d.cfg.Driver }

func (d *EmailDriver) Capability() bridge.CardCapability {
	cap := bridge.CardCapability{
		Tier:                  bridge.TierPlaintextCommand,
		SupportsNativeCard:    false,
		SupportsInlineButtons: false,
		SupportsUpdate:        false,
		MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		PWABaseURL:            d.cfg.PWABaseURL,
	}
	if d.cfg.PWASignSecret != "" {
		secret := d.cfg.PWASignSecret
		cap.LinkSigner = func(shortID, rawURL string) string {
			return bridge.SignPWALink(secret, rawURL, shortID, time.Now().UTC(), 24*time.Hour)
		}
	}
	return cap
}

func (d *EmailDriver) Start(ctx context.Context, onEvent func(context.Context, DriverEvent)) error {
	d.mu.Lock()
	d.state = "running"
	d.updatedAt = time.Now().UTC()
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.state = "stopped"
		d.updatedAt = time.Now().UTC()
		d.mu.Unlock()
	}()

	if d.transport == nil {
		<-ctx.Done()
		return ctx.Err()
	}

	pollOnce := func() {
		raws, err := d.transport.FetchUnread(ctx)
		if err != nil {
			return
		}
		for _, raw := range raws {
			parsed, err := ParseRawEmail(raw)
			if err != nil {
				continue
			}
			body := parsed.TextBody
			if body == "" {
				body = parsed.HTMLBody
			}
			content := body
			if parsed.Subject != "" && !strings.HasPrefix(strings.TrimSpace(body), "/") {
				content = "**" + parsed.Subject + "**\n\n" + body
			}
			if onEvent != nil {
				onEvent(ctx, DriverEvent{
					Driver:            d.DriverName(),
					DeliveryID:        parsed.MessageID,
					Type:              bridge.FrameInboundMessage,
					SpaceSlug:         d.cfg.TargetSpaceSlug,
					ExternalThreadKey: parsed.ThreadKey,
					ExternalMessageID: parsed.MessageID,
					SenderHandle:      parsed.FromAddress,
					SenderName:        parsed.FromName,
					ContentMarkdown:   content,
					Attachments:       parsed.Attachments,
					OccurredAt:        parsed.SentAt,
				})
			}
		}
	}

	pollOnce()
	ticker := time.NewTicker(d.cfg.PollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			pollOnce()
		}
	}
}

func (d *EmailDriver) Stop(_ context.Context) error {
	d.mu.Lock()
	d.state = "stopped"
	d.updatedAt = time.Now().UTC()
	d.mu.Unlock()
	return nil
}

func (d *EmailDriver) SendCard(ctx context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	if d.transport == nil {
		return "", fmt.Errorf("%w: email transport not configured", ErrDriverNotStarted)
	}
	to := strings.TrimSpace(threadKey)
	if to == "" {
		to = strings.TrimSpace(d.cfg.DefaultRecipient)
	}
	if to == "" {
		return "", fmt.Errorf("%w: email recipient is required", ErrInvalidInput)
	}
	subject, plainBody, htmlBody, err := RenderEmailApproval(card, d.Capability())
	if err != nil {
		return "", err
	}
	return d.transport.SendMail(ctx, to, subject, plainBody, htmlBody)
}

func (d *EmailDriver) UpdateCard(ctx context.Context, threadKey, _ string, card *extsdk.AbstractCardIR) error {
	// Email is immutable once delivered; send a concise follow-up status notification when recipient is known.
	if d.transport == nil || strings.TrimSpace(threadKey) == "" {
		return nil
	}
	_, err := d.SendCard(ctx, threadKey, card)
	return err
}

func (d *EmailDriver) Health() DriverHealth {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return DriverHealth{
		Driver:    d.DriverName(),
		State:     d.state,
		UpdatedAt: d.updatedAt,
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
