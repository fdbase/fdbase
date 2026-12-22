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

func renderNativeCard(card *extsdk.AbstractCardIR, dialect CardDialect, pwaURL string) (json.RawMessage, error) {
	switch dialect {
	case DialectFeishu:
		return renderFeishuCard(card, pwaURL)
	case DialectWeCom:
		return renderWeComCard(card, pwaURL)
	default:
		return renderGenericNativeCard(card, pwaURL)
	}
}

func renderFeishuCard(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	elements := make([]map[string]any, 0, len(card.Sections)*2+2)
	if strings.TrimSpace(card.Summary) != "" {
		elements = append(elements, map[string]any{
			"tag":     "markdown",
			"content": card.Summary,
		})
	}
	for _, sec := range card.Sections {
		var secLines []string
		if strings.TrimSpace(sec.Heading) != "" {
			secLines = append(secLines, "**"+strings.TrimSpace(sec.Heading)+"**")
		}
		if strings.TrimSpace(sec.Markdown) != "" && strings.TrimSpace(sec.Markdown) != strings.TrimSpace(card.Summary) {
			secLines = append(secLines, strings.TrimSpace(sec.Markdown))
		}
		for _, k := range sortedKeys(sec.Fields) {
			secLines = append(secLines, fmt.Sprintf("- **%s**: %s", k, sec.Fields[k]))
		}
		if len(secLines) > 0 {
			elements = append(elements, map[string]any{
				"tag":     "markdown",
				"content": strings.Join(secLines, "\n"),
			})
		}
	}

	if len(card.Actions) > 0 {
		btns := make([]map[string]any, 0, len(card.Actions))
		for _, act := range card.Actions {
			btnType := "default"
			switch act.Style {
			case "primary":
				btnType = "primary"
			case "danger":
				btnType = "danger"
			}
			btns = append(btns, map[string]any{
				"tag":  "button",
				"type": btnType,
				"text": map[string]any{
					"tag":     "plain_text",
					"content": act.Label,
				},
				"value": map[string]any{
					"card_id":        card.CardID,
					"action_id":      act.ID,
					"callback_token": act.CallbackToken,
				},
			})
		}
		elements = append(elements, map[string]any{
			"tag":     "action",
			"actions": btns,
		})
	}

	if pwaURL != "" {
		elements = append(elements, map[string]any{
			"tag":     "markdown",
			"content": fmt.Sprintf("[Open in FDBase PWA](%s)", pwaURL),
		})
	}

	template := "blue"
	if len(card.Actions) == 0 {
		template = "grey"
	}

	payload := map[string]any{
		"schema": "2.0",
		"config": map[string]any{
			"wide_screen_mode": true,
			"update_multi":     true,
		},
		"header": map[string]any{
			"template": template,
			"title": map[string]any{
				"tag":     "plain_text",
				"content": card.Title,
			},
		},
		"body": map[string]any{
			"elements": elements,
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("bridge: marshal feishu card: %w", err)
	}
	return raw, nil
}

func renderWeComCard(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	horiz := make([]map[string]any, 0)
	for _, sec := range card.Sections {
		for _, k := range sortedKeys(sec.Fields) {
			horiz = append(horiz, map[string]any{
				"keyname": k,
				"value":   sec.Fields[k],
			})
		}
	}

	buttons := make([]map[string]any, 0, len(card.Actions))
	for _, act := range card.Actions {
		style := 2
		switch act.Style {
		case "primary":
			style = 1
		case "danger":
			style = 3
		}
		buttons = append(buttons, map[string]any{
			"text":  act.Label,
			"style": style,
			"key":   act.CallbackToken,
		})
	}

	templateCard := map[string]any{
		"card_type": "button_interaction",
		"task_id":   card.CardID,
		"main_title": map[string]any{
			"title": card.Title,
			"desc":  card.Summary,
		},
		"horizontal_content_list": horiz,
		"button_list":             buttons,
	}
	if pwaURL != "" {
		templateCard["card_action"] = map[string]any{
			"type": 1,
			"url":  pwaURL,
		}
	}

	payload := map[string]any{
		"msgtype":       "template_card",
		"template_card": templateCard,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("bridge: marshal wecom template_card: %w", err)
	}
	return raw, nil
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
