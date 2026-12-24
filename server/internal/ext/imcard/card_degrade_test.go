package imcard

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func sampleApprovalCard(shortID string) *extsdk.AbstractCardIR {
	return &extsdk.AbstractCardIR{
		CardID:  "apv_" + shortID,
		Title:   "Approve Quote Discount / 审批报价折扣",
		Summary: "Order #PO-2026-019 margin dropped to 11.4% (threshold 15%).",
		Sections: []extsdk.CardSection{
			{
				Heading: "Decision Context",
				Fields: map[string]string{
					"customer": "Acme GmbH",
					"margin":   "11.4%",
					"space":    "sales-ops",
				},
			},
		},
		Actions: []extsdk.CardAction{
			{
				ID:            "approve",
				Label:         "Approve / 批准",
				Style:         "primary",
				CallbackToken: "apv:ok:" + shortID,
			},
			{
				ID:            "reject",
				Label:         "Reject / 驳回",
				Style:         "danger",
				CallbackToken: "apv:no:" + shortID,
			},
		},
		FallbackText: "Approve quote discount? Reply /批准 " + shortID,
		FallbackURL:  "https://box.example.com/approvals/" + shortID,
	}
}

func TestRenderCard_ThreeTierDegradation_And32ByteTokenLimit(t *testing.T) {
	shortID := "9f8e7d6c5b4a"
	card := sampleApprovalCard(shortID)

	// Tier 1a: Native Card (Feishu schema 2.0)
	feishuRendered, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            DialectFeishu,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("RenderCard Feishu failed: %v", err)
	}
	if feishuRendered.Tier != TierNativeCard || feishuRendered.Dialect != DialectFeishu {
		t.Fatalf("unexpected tier/dialect: %+v", feishuRendered)
	}
	var feishuObj map[string]any
	if err := json.Unmarshal(feishuRendered.NativePayload, &feishuObj); err != nil {
		t.Fatalf("invalid feishu JSON: %v", err)
	}
	if feishuObj["schema"] != "2.0" {
		t.Fatalf("expected feishu schema 2.0, got %v", feishuObj["schema"])
	}

	// Tier 1b: Native Card (WeCom template_card)
	wecomRendered, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            DialectWeCom,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("RenderCard WeCom failed: %v", err)
	}
	var wecomObj map[string]any
	if err := json.Unmarshal(wecomRendered.NativePayload, &wecomObj); err != nil {
		t.Fatalf("invalid wecom JSON: %v", err)
	}
	if wecomObj["msgtype"] != "template_card" {
		t.Fatalf("expected wecom template_card, got %v", wecomObj["msgtype"])
	}

	// Tier 2: Inline Buttons
	inlineRendered, err := RenderCard(card, CardCapability{
		SupportsInlineButtons: true,
	})
	if err != nil {
		t.Fatalf("RenderCard InlineButtons failed: %v", err)
	}
	if inlineRendered.Tier != TierInlineButtons {
		t.Fatalf("expected TierInlineButtons, got %s", inlineRendered.Tier)
	}
	if len(inlineRendered.Buttons) != 2 {
		t.Fatalf("expected 2 buttons, got %d", len(inlineRendered.Buttons))
	}
	for _, b := range inlineRendered.Buttons {
		if len(b.CallbackToken) > extsdk.MaxCallbackTokenBytes {
			t.Fatalf("button token exceeded 32 bytes: %q", b.CallbackToken)
		}
	}

	// Tier 3: Plaintext Command + Signed Mobile PWA Link (WeChat ClawBot 1v1 / Email / SMS)
	signSecret := "pwa-hmac-signing-key"
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	plainRendered, err := RenderCard(card, CardCapability{
		Tier: TierPlaintextCommand,
		LinkSigner: func(sid, rawURL string) string {
			return SignPWALink(signSecret, rawURL, sid, now, time.Hour)
		},
	})
	if err != nil {
		t.Fatalf("RenderCard PlaintextCommand failed: %v", err)
	}
	if plainRendered.Tier != TierPlaintextCommand {
		t.Fatalf("expected TierPlaintextCommand, got %s", plainRendered.Tier)
	}
	if !strings.Contains(plainRendered.Text, "/批准 "+shortID) || !strings.Contains(plainRendered.Text, "/驳回 "+shortID) {
		t.Fatalf("expected plaintext approval commands in body, got:\n%s", plainRendered.Text)
	}
	if !strings.Contains(plainRendered.SignedPWAURL, "sig=") {
		t.Fatalf("expected signed PWA URL, got %q", plainRendered.SignedPWAURL)
	}
	verifiedID, ok := VerifyPWALink(signSecret, plainRendered.SignedPWAURL, now.Add(30*time.Minute))
	if !ok || verifiedID != shortID {
		t.Fatalf("expected VerifyPWALink to succeed for %s, got ok=%v id=%q", shortID, ok, verifiedID)
	}
	if _, ok := VerifyPWALink(signSecret, plainRendered.SignedPWAURL, now.Add(2*time.Hour)); ok {
		t.Fatal("expected expired PWA link to fail verification")
	}

	// ParsePlaintextCommand checks
	dec, id, note, ok := ParsePlaintextCommand("/批准 " + shortID + " 同意特批")
	if !ok || dec != "approved" || id != shortID || note != "同意特批" {
		t.Fatalf("unexpected ParsePlaintextCommand result: dec=%q id=%q note=%q ok=%v", dec, id, note, ok)
	}
	dec, id, note, ok = ParsePlaintextCommand("/驳回 apv_" + shortID + " 毛利过低")
	if !ok || dec != "rejected" || id != shortID || note != "毛利过低" {
		t.Fatalf("unexpected ParsePlaintextCommand reject result: dec=%q id=%q note=%q ok=%v", dec, id, note, ok)
	}

	// Strict <=32B CallbackToken check: 33-byte token MUST fail.
	oversized := sampleApprovalCard(shortID)
	oversized.Actions[0].CallbackToken = strings.Repeat("x", 33)
	if _, err := RenderCard(oversized, CardCapability{Tier: TierInlineButtons}); err == nil {
		t.Fatal("expected RenderCard to reject >32B callback_token")
	}
}

func TestCardDialectRegistry_PluggableAndFallback(t *testing.T) {
	card := sampleApprovalCard("dial123456")
	const customDialect CardDialect = "custom-im"

	// Unregistered dialect cleanly falls back to universal AbstractCardIR generic schema.
	fallback, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("fallback RenderCard failed: %v", err)
	}
	var genericObj map[string]any
	if err := json.Unmarshal(fallback.NativePayload, &genericObj); err != nil {
		t.Fatalf("unmarshal fallback payload: %v", err)
	}
	if genericObj["schema"] != "fdbase.card/v1" {
		t.Fatalf("expected universal fallback schema fdbase.card/v1, got %v", genericObj["schema"])
	}

	// Register custom dialect dynamically -> RenderCard dispatches to it.
	RegisterCardDialect(customDialect, func(c *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
		return json.Marshal(map[string]any{
			"dialect": "custom-im",
			"card_id": c.CardID,
			"pwa":     pwaURL,
		})
	})
	t.Cleanup(func() { UnregisterCardDialect(customDialect) })

	customRes, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("custom RenderCard failed: %v", err)
	}
	var customObj map[string]any
	if err := json.Unmarshal(customRes.NativePayload, &customObj); err != nil {
		t.Fatalf("unmarshal custom payload: %v", err)
	}
	if customObj["dialect"] != "custom-im" || customObj["card_id"] != card.CardID {
		t.Fatalf("unexpected custom dialect payload: %+v", customObj)
	}

	// Unregister -> cleanly falls back again.
	UnregisterCardDialect(customDialect)
	afterUnreg, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("post-unregister RenderCard failed: %v", err)
	}
	var genericObj2 map[string]any
	_ = json.Unmarshal(afterUnreg.NativePayload, &genericObj2)
	if genericObj2["schema"] != "fdbase.card/v1" {
		t.Fatalf("expected fallback after UnregisterCardDialect, got %v", genericObj2["schema"])
	}
}

func TestAdapterRegistryAndCardDegradeEdgeCases(t *testing.T) {
	// AdapterRegistry alias & capability registration / unregistration
	RegisterAdapterAlias("", "x")
	RegisterAdapterAlias("x", "")
	RegisterAdapterAlias("custom_alias", "custom-target")
	if got := NormalizeAdapterRouteKey("channel-custom_alias"); got != "custom-target" {
		t.Fatalf("NormalizeAdapterRouteKey = %q, want custom-target", got)
	}
	if got := NormalizeAdapterRouteKey("   "); got != "" {
		t.Fatalf("expected empty key for blank input, got %q", got)
	}

	RegisterAdapterCardCapability("", CardCapability{})
	RegisterAdapterCardCapability("custom-target", CardCapability{SupportsNativeCard: true, MaxCallbackBytes: 999})
	capGot, ok := ResolveAdapterCardCapability("custom_alias")
	if !ok || !capGot.SupportsNativeCard || capGot.MaxCallbackBytes != extsdk.MaxCallbackTokenBytes {
		t.Fatalf("ResolveAdapterCardCapability = (%+v, %v)", capGot, ok)
	}
	UnregisterAdapterCardCapability("")
	UnregisterAdapterCardCapability("custom-target")
	if _, ok := ResolveAdapterCardCapability(""); ok {
		t.Fatal("expected false for blank adapter")
	}

	// Plaintext fallback in CardCapabilityFromChannelContribution
	plainCap := CardCapabilityFromChannelContribution(extsdk.ChannelContribution{Driver: "sms", MaxCallbackTokenBytes: 99})
	if plainCap.Tier != TierPlaintextCommand || plainCap.MaxCallbackBytes != extsdk.MaxCallbackTokenBytes {
		t.Fatalf("unexpected plain capability: %+v", plainCap)
	}

	// discoverPluginsDir with FDBASE_PLUGINS_DIR
	tmpPlugins := t.TempDir()
	t.Setenv("FDBASE_PLUGINS_DIR", tmpPlugins)
	if dir := discoverPluginsDir(); dir != tmpPlugins {
		t.Fatalf("discoverPluginsDir() = %q, want %q", dir, tmpPlugins)
	}
	// Exercise ensureManifestDefaults on fresh AdapterRegistry instance
	pluginSub := filepath.Join(tmpPlugins, "channel-demo")
	_ = os.MkdirAll(pluginSub, 0o755)
	_ = os.WriteFile(filepath.Join(pluginSub, "fdbase-extension.json"), []byte(`{
	  "schemaVersion": "fdbase.ext/v1",
	  "id": "fdbase.ch-demo",
	  "slug": "channel-demo",
	  "version": "1.0.0",
	  "name": {"en": "Demo"},
	  "license": "MIT",
	  "runtime": {"tier": "sidecar", "transport": "reverse_ws"},
	  "contributes": {"channels": [{"driver": "demo-im", "supportsCards": true, "supportsButtons": true}]}
	}`), 0o600)
	localReg := newAdapterRegistry()
	localReg.ensureManifestDefaults()
	if c, ok := localReg.caps["demo-im"]; !ok || c.Tier != TierNativeCard {
		t.Fatalf("expected demo-im seeded from manifest, got (%+v, %v)", c, ok)
	}

	// CardCapability ResolveTier & EffectiveMaxCallbackBytes
	if (CardCapability{SupportsNativeCard: true}).ResolveTier() != TierNativeCard {
		t.Fatal("expected TierNativeCard")
	}
	if (CardCapability{SupportsInlineButtons: true}).ResolveTier() != TierInlineButtons {
		t.Fatal("expected TierInlineButtons")
	}
	if (CardCapability{}).ResolveTier() != TierPlaintextCommand {
		t.Fatal("expected TierPlaintextCommand")
	}
	if got := (CardCapability{MaxCallbackBytes: 16}).EffectiveMaxCallbackBytes(); got != 16 {
		t.Fatalf("EffectiveMaxCallbackBytes(16) = %d", got)
	}

	// RenderCard edge cases: nil, invalid, token > custom MaxCallbackBytes, plaintext with no actions + relative PWA URL
	if _, err := RenderCard(nil, CardCapability{}); !errors.Is(err, ErrNilCard) {
		t.Fatalf("expected ErrNilCard, got %v", err)
	}
	if _, err := RenderCard(&extsdk.AbstractCardIR{}, CardCapability{}); err == nil {
		t.Fatal("expected invalid card error")
	}
	cardWithToken := &extsdk.AbstractCardIR{
		CardID:       "apv_short99",
		Title:        "Approve Deploy",
		Summary:      "Prod release",
		FallbackText: "Approve",
		FallbackURL:  "/approvals/short99",
		Actions:      []extsdk.CardAction{{ID: "ok", Label: "OK", CallbackToken: "12345678901234567"}},
	}
	if _, err := RenderCard(cardWithToken, CardCapability{MaxCallbackBytes: 8}); !errors.Is(err, ErrCallbackTokenLength) {
		t.Fatalf("expected ErrCallbackTokenLength for custom 8B cap, got %v", err)
	}
	// Plaintext card without actions falls back to CardID (stripping apv_) & relative FallbackURL joined with PWABaseURL
	noActCard := &extsdk.AbstractCardIR{
		CardID:       "apv_xyz789",
		Title:        "Notice",
		FallbackText: "Notice body",
		FallbackURL:  "/approvals/xyz789",
	}
	rendered, err := RenderCard(noActCard, CardCapability{
		Tier:       TierPlaintextCommand,
		PWABaseURL: "https://app.example.com/",
		LinkSigner: func(shortID, rawURL string) string {
			return SignPWALink("secret-key", rawURL, shortID, time.Unix(1700000000, 0), time.Hour)
		},
	})
	if err != nil {
		t.Fatalf("RenderCard no-actions failed: %v", err)
	}
	if rendered.ShortID != "xyz789" || !strings.Contains(rendered.Text, "ID: xyz789") || !strings.HasPrefix(rendered.SignedPWAURL, "https://app.example.com/approvals/xyz789?") {
		t.Fatalf("unexpected rendered card: %+v", rendered)
	}

	// SignPWALink & VerifyPWALink edge cases
	if SignPWALink("sec", "", "id", time.Time{}, 0) != "" {
		t.Fatal("expected empty string for empty rawURL")
	}
	if SignPWALink("", "https://example.com/a", "id", time.Time{}, 0) != "https://example.com/a" {
		t.Fatal("expected unsigned URL when secret empty")
	}
	signedDefault := SignPWALink("sec", "https://example.com/a", "id1", time.Time{}, 0)
	if id, ok := VerifyPWALink("sec", signedDefault, time.Time{}); !ok || id != "id1" {
		t.Fatalf("VerifyPWALink valid failed: id=%q ok=%v", id, ok)
	}
	if _, ok := VerifyPWALink("", signedDefault, time.Now()); ok {
		t.Fatal("VerifyPWALink must reject empty secret")
	}
	if _, ok := VerifyPWALink("sec", "://bad-url", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject unparseable URL")
	}
	if _, ok := VerifyPWALink("sec", "https://example.com/a?aid=1", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject missing exp/sig")
	}
	if _, ok := VerifyPWALink("sec", "https://example.com/a?exp=notanint&sig=abc", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject non-int exp")
	}
	if _, ok := VerifyPWALink("sec", signedDefault, time.Now().Add(48*time.Hour)); ok {
		t.Fatal("VerifyPWALink must reject expired link")
	}
	if _, ok := VerifyPWALink("wrong-sec", signedDefault, time.Now()); ok {
		t.Fatal("VerifyPWALink must reject wrong secret")
	}

	// ParsePlaintextCommand edge cases
	if _, _, _, ok := ParsePlaintextCommand("  "); ok {
		t.Fatal("empty command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/approve"); ok {
		t.Fatal("single-word command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/unknown abc"); ok {
		t.Fatal("unknown command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/approve apv_"); ok {
		t.Fatal("empty shortID after apv_ must fail")
	}
	dec, sid, note, ok := ParsePlaintextCommand("/reject apv_42 too risky")
	if !ok || dec != "rejected" || sid != "42" || note != "too risky" {
		t.Fatalf("unexpected ParsePlaintextCommand: (%q,%q,%q,%v)", dec, sid, note, ok)
	}

	// CardDialectRegistry nil guards & DefaultCardDialectRegistry
	var nilReg *CardDialectRegistry
	nilReg.Register("x", func(*extsdk.AbstractCardIR, string) (json.RawMessage, error) { return nil, nil })
	nilReg.Unregister("x")
	if _, ok := nilReg.Lookup("x"); ok {
		t.Fatal("nil CardDialectRegistry.Lookup must return false")
	}
	if DefaultCardDialectRegistry() == nil {
		t.Fatal("DefaultCardDialectRegistry must not be nil")
	}
}
