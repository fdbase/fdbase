package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// CardTier identifies one of the 3 FDBase Channel Plugin Protocol v1.0 card degradation tiers.
type CardTier string

const (
	// TierNativeCard renders platform-native interactive cards (Feishu Interactive Card,
	// WeCom template_card, or generic structured card JSON).
	TierNativeCard CardTier = "native_card"

	// TierInlineButtons renders message text accompanied by interactive inline buttons
	// whose CallbackToken is strictly validated to <= 32 bytes.
	TierInlineButtons CardTier = "inline_buttons"

	// TierPlaintextCommand renders a plaintext summary with "/批准 <shortID>" / "/驳回 <shortID>"
	// reply commands plus a signed mobile PWA approval direct link (WeChat ClawBot 1v1 / Email / SMS).
	TierPlaintextCommand CardTier = "plaintext_command"
)

// CardDialect selects the native interactive card schema when rendering TierNativeCard.
type CardDialect string

const (
	DialectGeneric CardDialect = "generic"
	DialectFeishu  CardDialect = "feishu"
	DialectWeCom   CardDialect = "wecom"
)

var (
	ErrNilCard             = errors.New("bridge: abstract card IR is nil")
	ErrCallbackTokenLength = errors.New("bridge: callback_token exceeds 32-byte protocol limit")
)

// CardCapability declares the rendering capabilities of a channel driver or external plugin.
type CardCapability struct {
	Tier                  CardTier    `json:"tier,omitempty"`
	Dialect               CardDialect `json:"dialect,omitempty"`
	SupportsNativeCard    bool        `json:"supports_native_card"`
	SupportsInlineButtons bool        `json:"supports_inline_buttons"`
	SupportsUpdate        bool        `json:"supports_update"`
	MaxCallbackBytes      int         `json:"max_callback_bytes,omitempty"`
	PWABaseURL            string      `json:"pwa_base_url,omitempty"`
	// LinkSigner optionally signs mobile PWA approval links (e.g. appending exp & sig params).
	LinkSigner func(shortID, rawURL string) string `json:"-"`
}

// ResolveTier deterministically selects the highest degradation tier supported by capability.
func (c CardCapability) ResolveTier() CardTier {
	switch c.Tier {
	case TierNativeCard, TierInlineButtons, TierPlaintextCommand:
		return c.Tier
	}
	if c.SupportsNativeCard {
		return TierNativeCard
	}
	if c.SupportsInlineButtons {
		return TierInlineButtons
	}
	return TierPlaintextCommand
}

// EffectiveMaxCallbackBytes returns the enforced byte cap for callback tokens (always <= 32B).
func (c CardCapability) EffectiveMaxCallbackBytes() int {
	if c.MaxCallbackBytes <= 0 || c.MaxCallbackBytes > extsdk.MaxCallbackTokenBytes {
		return extsdk.MaxCallbackTokenBytes
	}
	return c.MaxCallbackBytes
}

// InlineButton is a channel-agnostic inline button emitted by TierInlineButtons.
type InlineButton struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	Style         string `json:"style,omitempty"`
	CallbackToken string `json:"callback_token"`
}

// RenderedCard holds the output of RenderCard after applying 3-tier graceful degradation.
type RenderedCard struct {
	Tier          CardTier        `json:"tier"`
	Dialect       CardDialect     `json:"dialect,omitempty"`
	CardID        string          `json:"card_id"`
	ShortID       string          `json:"short_id,omitempty"`
	NativePayload json.RawMessage `json:"native_payload,omitempty"`
	Text          string          `json:"text"`
	Buttons       []InlineButton  `json:"buttons,omitempty"`
	Commands      []string        `json:"commands,omitempty"`
	SignedPWAURL  string          `json:"signed_pwa_url,omitempty"`
}

// RenderCard transforms an extsdk.AbstractCardIR into a RenderedCard according to the target
// channel's CardCapability, enforcing the Channel Protocol v1.0 <= 32B callback token invariant
// and 3-tier degradation (TierNativeCard -> TierInlineButtons -> TierPlaintextCommand).
func RenderCard(card *extsdk.AbstractCardIR, capability CardCapability) (*RenderedCard, error) {
	if card == nil {
		return nil, ErrNilCard
	}
	if err := card.Validate(); err != nil {
		return nil, err
	}

	maxBytes := capability.EffectiveMaxCallbackBytes()
	for i, act := range card.Actions {
		if len(act.CallbackToken) == 0 || len(act.CallbackToken) > maxBytes {
			return nil, fmt.Errorf("%w: action[%d] %q token len=%d max=%d", ErrCallbackTokenLength, i, act.ID, len(act.CallbackToken), maxBytes)
		}
	}

	shortID := extractCardShortID(card)
	pwaURL := resolveSignedPWAURL(card, shortID, capability)
	tier := capability.ResolveTier()

	out := &RenderedCard{
		Tier:         tier,
		CardID:       card.CardID,
		ShortID:      shortID,
		SignedPWAURL: pwaURL,
	}

	switch tier {
	case TierNativeCard:
		dialect := capability.Dialect
		if dialect == "" {
			dialect = DialectGeneric
		}
		out.Dialect = dialect
		payload, err := renderNativeCard(card, dialect, pwaURL)
		if err != nil {
			return nil, err
		}
		out.NativePayload = payload
		out.Text = buildStructuredText(card)

	case TierInlineButtons:
		out.Text = buildStructuredText(card)
		if len(card.Actions) > 0 {
			out.Buttons = make([]InlineButton, 0, len(card.Actions))
			for _, act := range card.Actions {
				out.Buttons = append(out.Buttons, InlineButton{
					ID:            act.ID,
					Label:         act.Label,
					Style:         act.Style,
					CallbackToken: act.CallbackToken,
				})
			}
		}

	case TierPlaintextCommand:
		var cmds []string
		if len(card.Actions) > 0 && shortID != "" {
			cmds = []string{
				"/批准 " + shortID,
				"/驳回 " + shortID,
			}
		}
		out.Commands = cmds
		out.Text = buildPlaintextCommandBody(card, shortID, cmds, pwaURL)
	}

	return out, nil
}

// SignPWALink appends an HMAC-SHA256 signature and expiration timestamp to a mobile PWA approval URL
// so channels downgraded to TierPlaintextCommand (WeChat ClawBot 1v1, Email, SMS) can include a
// tamper-evident direct approval link.
func SignPWALink(secret, rawURL, id string, now time.Time, ttl time.Duration) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	if strings.TrimSpace(secret) == "" {
		return rawURL
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if ttl <= 0 {
		ttl = 24 * time.Hour
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}
	exp := strconv.FormatInt(now.UTC().Add(ttl).Unix(), 10)
	sig := computePWALinkSig(secret, id, exp)

	q := parsed.Query()
	if id != "" {
		q.Set("aid", id)
	}
	q.Set("exp", exp)
	q.Set("sig", sig)
	parsed.RawQuery = q.Encode()
	return parsed.String()
}

// VerifyPWALink verifies the HMAC signature and expiration on a URL produced by SignPWALink.
func VerifyPWALink(secret, rawURL string, now time.Time) (id string, ok bool) {
	if strings.TrimSpace(secret) == "" || strings.TrimSpace(rawURL) == "" {
		return "", false
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "", false
	}
	q := parsed.Query()
	id = strings.TrimSpace(q.Get("aid"))
	expStr := strings.TrimSpace(q.Get("exp"))
	sig := strings.TrimSpace(q.Get("sig"))
	if expStr == "" || sig == "" {
		return "", false
	}
	expUnix, err := strconv.ParseInt(expStr, 10, 64)
	if err != nil {
		return "", false
	}
	if now.UTC().Unix() > expUnix {
		return "", false
	}
	expected := computePWALinkSig(secret, id, expStr)
	if subtle.ConstantTimeCompare([]byte(expected), []byte(sig)) != 1 {
		return "", false
	}
	return id, true
}

func computePWALinkSig(secret, id, exp string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("fdbase:pwa-approval:v1:"))
	mac.Write([]byte(id))
	mac.Write([]byte(":"))
	mac.Write([]byte(exp))
	// 16-byte (32 hex chars) truncated HMAC keeps mobile links compact while maintaining 128-bit security.
	return hex.EncodeToString(mac.Sum(nil)[:16])
}

// ParsePlaintextCommand parses a channel plaintext approval command such as:
//   - "/批准 abc123 [optional note]"
//   - "/驳回 abc123 [optional note]"
//   - "/approve abc123 [optional note]"
//   - "/reject abc123 [optional note]"
//
// Returns decision ("approved" | "rejected"), shortID, optional note, and ok.
func ParsePlaintextCommand(text string) (decision, shortID, note string, ok bool) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", "", "", false
	}
	fields := strings.Fields(trimmed)
	if len(fields) < 2 {
		return "", "", "", false
	}
	cmd := strings.ToLower(fields[0])
	switch cmd {
	case "/批准", "/同意", "/approve", "/ok":
		decision = "approved"
	case "/驳回", "/拒绝", "/reject", "/deny":
		decision = "rejected"
	default:
		return "", "", "", false
	}
	shortID = strings.TrimPrefix(strings.TrimSpace(fields[1]), "apv_")
	if shortID == "" {
		return "", "", "", false
	}
	if len(fields) > 2 {
		note = strings.TrimSpace(strings.Join(fields[2:], " "))
	}
	return decision, shortID, note, true
}

func extractCardShortID(card *extsdk.AbstractCardIR) string {
	for _, act := range card.Actions {
		tok := strings.TrimSpace(act.CallbackToken)
		if idx := strings.LastIndex(tok, ":"); idx >= 0 && idx < len(tok)-1 {
			return tok[idx+1:]
		}
	}
	id := strings.TrimSpace(card.CardID)
	id = strings.TrimPrefix(id, "apv_")
	return id
}

func resolveSignedPWAURL(card *extsdk.AbstractCardIR, shortID string, cap CardCapability) string {
	rawURL := strings.TrimSpace(card.FallbackURL)
	if rawURL == "" && strings.TrimSpace(cap.PWABaseURL) != "" && shortID != "" {
		rawURL = strings.TrimRight(strings.TrimSpace(cap.PWABaseURL), "/") + "/approvals/" + shortID
	} else if strings.HasPrefix(rawURL, "/") && strings.TrimSpace(cap.PWABaseURL) != "" {
		rawURL = strings.TrimRight(strings.TrimSpace(cap.PWABaseURL), "/") + rawURL
	}
	if rawURL != "" && cap.LinkSigner != nil {
		return cap.LinkSigner(shortID, rawURL)
	}
	return rawURL
}

func buildStructuredText(card *extsdk.AbstractCardIR) string {
	var b strings.Builder
	b.WriteString(card.Title)
	if strings.TrimSpace(card.Summary) != "" {
		b.WriteString("\n")
		b.WriteString(strings.TrimSpace(card.Summary))
	}
	for _, sec := range card.Sections {
		if strings.TrimSpace(sec.Heading) != "" {
			b.WriteString("\n\n")
			b.WriteString(strings.TrimSpace(sec.Heading))
		}
		if strings.TrimSpace(sec.Markdown) != "" && strings.TrimSpace(sec.Markdown) != strings.TrimSpace(card.Summary) {
			b.WriteString("\n")
			b.WriteString(strings.TrimSpace(sec.Markdown))
		}
		if len(sec.Fields) > 0 {
			keys := sortedKeys(sec.Fields)
			for _, k := range keys {
				b.WriteString("\n- ")
				b.WriteString(k)
				b.WriteString(": ")
				b.WriteString(sec.Fields[k])
			}
		}
	}
	return b.String()
}

func buildPlaintextCommandBody(card *extsdk.AbstractCardIR, shortID string, cmds []string, pwaURL string) string {
	var b strings.Builder
	b.WriteString(buildStructuredText(card))
	if len(cmds) > 0 {
		b.WriteString("\n\n回复口令 / Reply command:\n")
		b.WriteString(strings.Join(cmds, "  |  "))
	} else if shortID != "" {
		b.WriteString("\n\nID: ")
		b.WriteString(shortID)
	}
	if pwaURL != "" {
		b.WriteString("\n移动端审批直链 / Mobile PWA: ")
		b.WriteString(pwaURL)
	}
	return b.String()
}

// CardDialectRenderer renders an AbstractCardIR into a channel-native JSON card payload.
type CardDialectRenderer func(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error)

// CardDialectRegistry maps CardDialect identifiers to pluggable native card renderers.
// Any unregistered dialect falls back automatically to the universal AbstractCardIR generic renderer.
type CardDialectRegistry struct {
	mu        sync.RWMutex
	renderers map[CardDialect]CardDialectRenderer
}

// NewCardDialectRegistry creates an empty CardDialectRegistry.
func NewCardDialectRegistry() *CardDialectRegistry {
	return &CardDialectRegistry{renderers: make(map[CardDialect]CardDialectRenderer)}
}

// Register binds renderer to dialect (overwriting any previous registration for dialect).
func (r *CardDialectRegistry) Register(dialect CardDialect, renderer CardDialectRenderer) {
	if r == nil || dialect == "" || renderer == nil {
		return
	}
	r.mu.Lock()
	r.renderers[CardDialect(strings.ToLower(strings.TrimSpace(string(dialect))))] = renderer
	r.mu.Unlock()
}

// Unregister removes any custom renderer bound to dialect.
func (r *CardDialectRegistry) Unregister(dialect CardDialect) {
	if r == nil || dialect == "" {
		return
	}
	r.mu.Lock()
	delete(r.renderers, CardDialect(strings.ToLower(strings.TrimSpace(string(dialect)))))
	r.mu.Unlock()
}

// Lookup returns the registered CardDialectRenderer for dialect, if any.
func (r *CardDialectRegistry) Lookup(dialect CardDialect) (CardDialectRenderer, bool) {
	if r == nil {
		return nil, false
	}
	r.mu.RLock()
	fn, ok := r.renderers[CardDialect(strings.ToLower(strings.TrimSpace(string(dialect))))]
	r.mu.RUnlock()
	return fn, ok
}

// Render invokes the registered renderer for dialect or falls back to renderGenericNativeCard.
func (r *CardDialectRegistry) Render(dialect CardDialect, card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	if fn, ok := r.Lookup(dialect); ok && fn != nil {
		return fn(card, pwaURL)
	}
	return renderGenericNativeCard(card, pwaURL)
}

var defaultCardDialectRegistry = NewCardDialectRegistry()

// DefaultCardDialectRegistry returns the process-wide pluggable CardDialectRegistry.
func DefaultCardDialectRegistry() *CardDialectRegistry { return defaultCardDialectRegistry }

// RegisterCardDialect registers a pluggable native card renderer on the default registry.
func RegisterCardDialect(dialect CardDialect, renderer CardDialectRenderer) {
	defaultCardDialectRegistry.Register(dialect, renderer)
}

// UnregisterCardDialect removes a native card renderer from the default registry.
func UnregisterCardDialect(dialect CardDialect) {
	defaultCardDialectRegistry.Unregister(dialect)
}

func renderNativeCard(card *extsdk.AbstractCardIR, dialect CardDialect, pwaURL string) (json.RawMessage, error) {
	return defaultCardDialectRegistry.Render(dialect, card, pwaURL)
}

func renderGenericNativeCard(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	payload := map[string]any{
		"schema":        "fdbase.card/v1",
		"card_id":       card.CardID,
		"title":         card.Title,
		"summary":       card.Summary,
		"sections":      card.Sections,
		"actions":       card.Actions,
		"fallback_text": card.FallbackText,
		"fallback_url":  pwaURL,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("bridge: marshal generic native card: %w", err)
	}
	return raw, nil
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
