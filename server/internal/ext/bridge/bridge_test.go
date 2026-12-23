package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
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

func TestHMAC_SignVerify_ReplayWindow_AndDedupe(t *testing.T) {
	baseNow := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	curNow := baseNow
	verifier := NewWebhookVerifier(
		WithClock(func() time.Time { return curNow }),
		WithReplayWindow(300*time.Second),
		WithDedupeTTL(10*time.Minute),
	)

	secret := "whsec_fdbase_test_secret_123456"
	body := []byte(`{"type":"card_action","callback_token":"apv:ok:abc123456789"}`)

	// 1. Valid signature at exact time.
	tsHeader, sigHeader := SignWebhookAt(secret, baseNow, body)
	if !strings.HasPrefix(sigHeader, SignaturePrefix) {
		t.Fatalf("expected sha256= prefix, got %q", sigHeader)
	}
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-001", body); err != nil {
		t.Fatalf("expected valid webhook to pass, got %v", err)
	}

	// 2. Duplicate delivery_id must be rejected by in-memory idempotency dedupe table.
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-001", body); !errors.Is(err, ErrDuplicateDelivery) {
		t.Fatalf("expected ErrDuplicateDelivery, got %v", err)
	}

	// 3. Within ±300s boundary (+299s and -299s) must pass with fresh delivery IDs.
	tsPast := strconv.FormatInt(baseNow.Add(-299*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsPast, SignWebhook(secret, tsPast, body), "dlv-002", body); err != nil {
		t.Fatalf("expected -299s timestamp to pass, got %v", err)
	}
	tsFuture := strconv.FormatInt(baseNow.Add(299*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsFuture, SignWebhook(secret, tsFuture, body), "dlv-003", body); err != nil {
		t.Fatalf("expected +299s timestamp to pass, got %v", err)
	}

	// 4. Outside ±300s replay window (-301s and +301s) must be rejected.
	tsTooOld := strconv.FormatInt(baseNow.Add(-301*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsTooOld, SignWebhook(secret, tsTooOld, body), "dlv-004", body); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow for -301s, got %v", err)
	}
	tsTooFuture := strconv.FormatInt(baseNow.Add(301*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsTooFuture, SignWebhook(secret, tsTooFuture, body), "dlv-005", body); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow for +301s, got %v", err)
	}

	// 5. Tampered body or wrong secret must fail AND must NOT poison delivery_id in dedupe table.
	if err := verifier.Verify(secret, tsHeader, "sha256="+strings.Repeat("0", 64), "dlv-006", body); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-006", body); err != nil {
		t.Fatalf("expected unpoisoned dlv-006 to succeed with valid signature, got %v", err)
	}

	// 6. Verify package-level VerifyWebhook convenience wrapper works with real clock.
	nowTS, nowSig := SignWebhookAt(secret, time.Now().UTC(), body)
	if err := VerifyWebhook(secret, nowTS, nowSig, "pkg-dlv-"+nowTS, body); err != nil {
		t.Fatalf("VerifyWebhook failed: %v", err)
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

func TestIntersectGroupPermission_AntiEscalation(t *testing.T) {
	spaceA := "space-sales-001"

	// Case 1: Org owner in a read-only bound group is strictly capped at read (no escalation).
	res := IntersectGroupPermission("owner",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermRead, LocalOnly: true},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead || !res.LocalOnly {
		t.Fatalf("expected owner in read-only local group to be capped at read+local_only, got %+v", res)
	}
	for _, s := range res.EffectiveScopes {
		if strings.Contains(s, "write") || strings.Contains(s, "admin") || strings.Contains(s, "decide") {
			t.Fatalf("owner escalated beyond read-only group: got scope %q in %v", s, res.EffectiveScopes)
		}
	}

	// Case 2: Viewer in a write/admin group cannot escalate above viewer read scopes.
	res = IntersectGroupPermission("viewer",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead {
		t.Fatalf("expected viewer to be capped at read, got %+v", res)
	}

	// Case 3: Member with only read permission in a write group is capped at read.
	res = IntersectGroupPermission("member",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermRead},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermWrite},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead {
		t.Fatalf("expected read user in write group to get read, got %+v", res)
	}

	// Case 4: User without access to the group's bound space is denied.
	res = IntersectGroupPermission("member",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermNone},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermWrite},
	)
	if res.Allowed {
		t.Fatalf("expected denied when user has no space permission, got %+v", res)
	}

	// Case 5: Unbound group (missing space_id) is denied.
	res = IntersectGroupPermission("owner",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: "", Permission: SpacePermWrite},
	)
	if res.Allowed {
		t.Fatalf("expected denied for unbound group, got %+v", res)
	}

	// Case 6: Cross-space mismatch is denied.
	res = IntersectGroupPermission("admin",
		SpacePermission{SpaceID: "space-other", Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
	)
	if res.Allowed {
		t.Fatalf("expected denied on space_id mismatch, got %+v", res)
	}
}

func TestReverseWSHub_EndToEnd_JSONRPC_Outbound_Inbound_AndHealth(t *testing.T) {
	hub := NewReverseWSHub(
		WithHeartbeatInterval(2*time.Second),
		WithRPCTimeout(3*time.Second),
	)
	defer func() { _ = hub.Close() }()

	card := sampleApprovalCard("e2e123456789")
	const expectedToken = "plugin-secret-token"

	hub.SetInboundHandler(func(ctx context.Context, slug string, params ChannelInboundParams) (ChannelInboundResult, error) {
		afterRespond := func() {
			terminal := &extsdk.AbstractCardIR{
				CardID:       card.CardID,
				Title:        "[APPROVED] " + card.Title,
				Summary:      "Approved by " + params.ExternalUserID,
				FallbackText: "Approved",
			}
			_, _ = hub.SendOutbound(context.Background(), slug, ChannelOutboundParams{
				DeliveryID: "term-dlv-1",
				ChannelID:  params.ChannelID,
				Target:     params.ExternalThreadID,
				Text:       "[APPROVED] " + card.Title,
				Card:       terminal,
				ReplyTo:    "tg-msg-100",
			})
		}
		return ChannelInboundResult{
			OK:           true,
			Status:       "decided",
			Message:      "approved",
			AfterRespond: afterRespond,
		}, nil
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = hub.AcceptPlugin(w, r, slug, func(_ context.Context, _ string, req *http.Request) error {
			if ExtractPluginToken(req) != expectedToken {
				return errors.New("bad plugin token")
			}
			return nil
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Unauthorized dial must fail.
	if _, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-telegram/ws", nil); err == nil {
		t.Fatal("expected unauthorized plugin connection to fail")
	}

	// 2. Authorized external plugin connects with X-FDBase-Plugin-Token.
	headers := http.Header{HeaderPluginToken: []string{expectedToken}}
	client, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-telegram/ws", headers)
	if err != nil {
		t.Fatalf("DialTestPluginClient failed: %v", err)
	}
	defer func() { _ = client.Close() }()

	// 3. Plugin calls channel.register and receives JSON-RPC 2.0 result.
	regResp, err := client.CallRPC(ctx, "reg-1", MethodChannelRegister, ChannelRegisterParams{
		Slug:         "channel-telegram",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "inline_buttons", "buttons", "update"},
		Adapters:     []string{"telegram"},
	})
	if err != nil {
		t.Fatalf("channel.register failed: %v", err)
	}
	if regResp.Error != nil {
		t.Fatalf("channel.register returned RPC error: %v", regResp.Error)
	}
	var regResult ChannelRegisterResult
	if err := json.Unmarshal(regResp.Result, &regResult); err != nil || !regResult.OK || regResult.Slug != "channel-telegram" {
		t.Fatalf("unexpected channel.register result: %+v err=%v", regResult, err)
	}

	// Verify ConnectedSlugs & derived CardCapability.
	slugs := hub.ConnectedSlugs()
	if len(slugs) != 1 || slugs[0] != "channel-telegram" {
		t.Fatalf("expected connected slugs [channel-telegram], got %v", slugs)
	}
	cap, ok := hub.PluginCapability("channel-telegram")
	if !ok || cap.ResolveTier() != TierInlineButtons || !cap.SupportsUpdate {
		t.Fatalf("expected TierInlineButtons+SupportsUpdate capability, got ok=%v cap=%+v", ok, cap)
	}

	// 4. Control plane sends channel.outbound and waits for plugin JSON-RPC response.
	outErrCh := make(chan error, 1)
	var outRes ChannelOutboundResult
	go func() {
		var err error
		outRes, err = hub.SendOutbound(ctx, "channel-telegram", ChannelOutboundParams{
			DeliveryID: "dlv-card-1",
			ChannelID:  "ch-tg-1",
			Target:     "tg-chat-42",
			Text:       card.Title,
			Card:       card,
		})
		outErrCh <- err
	}()

	reqFrame, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read channel.outbound failed: %v", err)
	}
	if reqFrame.JSONRPC != JSONRPCVersion || reqFrame.Method != MethodChannelOutbound {
		t.Fatalf("expected channel.outbound JSON-RPC 2.0 request, got %+v", reqFrame)
	}
	if err := client.RespondResult(ctx, reqFrame.ID, ChannelOutboundResult{
		OK:                true,
		ExternalMessageID: "tg-msg-100",
	}); err != nil {
		t.Fatalf("respond channel.outbound failed: %v", err)
	}
	if err := <-outErrCh; err != nil {
		t.Fatalf("SendOutbound failed: %v", err)
	}
	if !outRes.OK || outRes.ExternalMessageID != "tg-msg-100" {
		t.Fatalf("unexpected outbound result: %+v", outRes)
	}

	// 5. Plugin sends channel.inbound -> receives fast JSON-RPC result + follow-up terminal channel.outbound.
	actionStart := time.Now()
	rawEvt, _ := json.Marshal(map[string]any{
		"event_type":     "card_action",
		"callback_token": card.Actions[0].CallbackToken,
		"card_id":        card.CardID,
		"action_id":      "approve",
	})
	if err := client.SendRequest(ctx, "in-1", MethodChannelInbound, ChannelInboundParams{
		ChannelID:        "ch-tg-1",
		ExternalThreadID: "tg-chat-42",
		ExternalUserID:   "@boss_alice",
		SenderName:       "Boss Alice",
		Text:             "approve",
		RawEvent:         rawEvt,
	}); err != nil {
		t.Fatalf("send channel.inbound failed: %v", err)
	}

	inResp, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read channel.inbound response failed: %v", err)
	}
	if elapsed := time.Since(actionStart); elapsed > 500*time.Millisecond {
		t.Fatalf("expected channel.inbound response within 500ms SLA, took %s", elapsed)
	}
	if inResp.Error != nil {
		t.Fatalf("unexpected channel.inbound RPC error: %v", inResp.Error)
	}
	var inRes ChannelInboundResult
	if err := json.Unmarshal(inResp.Result, &inRes); err != nil || !inRes.OK || inRes.Status != "decided" {
		t.Fatalf("unexpected channel.inbound result: %+v err=%v", inRes, err)
	}

	// Follow-up terminal channel.outbound triggered by AfterRespond.
	updReq, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read terminal channel.outbound failed: %v", err)
	}
	if updReq.Method != MethodChannelOutbound {
		t.Fatalf("expected channel.outbound for terminal card, got %+v", updReq)
	}
	var updParams ChannelOutboundParams
	if err := json.Unmarshal(updReq.Params, &updParams); err != nil {
		t.Fatalf("unmarshal terminal channel.outbound params: %v", err)
	}
	if updParams.Card == nil || !strings.HasPrefix(updParams.Card.Title, "[APPROVED]") || len(updParams.Card.Actions) != 0 {
		t.Fatalf("expected terminal approved card without actions, got %+v", updParams.Card)
	}
	_ = client.RespondResult(ctx, updReq.ID, ChannelOutboundResult{OK: true, ExternalMessageID: "tg-msg-101"})
}
