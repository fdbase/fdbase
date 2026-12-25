package channels

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type pgChannelFixture struct {
	pool  *pgxpool.Pool
	vault *platformcrypto.Vault
	store *Store
	orgID string
}

func openPGChannelFixture(t *testing.T) pgChannelFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 channel integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("channels.Migrate failed: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:  strings.Repeat("ab", 32),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	var orgID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, "ch-test-org-"+suffix, "Channels Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed test org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return pgChannelFixture{
		pool:  pool,
		vault: vault,
		store: NewStore(pool, vault),
		orgID: orgID,
	}
}

func TestPGStore_CRUD_RowAADEncryption_Masking_AndRiskAckEnforcement(t *testing.T) {
	fx := openPGChannelFixture(t)
	ctx := context.Background()

	// 1. Creating an unofficial_bridge plugin WITHOUT risk_ack=true MUST fail with ErrRiskAckRequired.
	_, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindExternalPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportReverseWS,
		Slug:          "wx-unofficial-bridge",
		Name:          "Community Unofficial Bridge",
		RiskLevel:     RiskUnofficialBridge,
		RiskAck:       false,
		WebhookSecret: "secret-should-not-save",
		Enabled:       true,
	})
	if !errors.Is(err, ErrRiskAckRequired) {
		t.Fatalf("expected ErrRiskAckRequired when creating unofficial_bridge without risk_ack, got %v", err)
	}

	// 2. Creating an unofficial_bridge plugin WITH risk_ack=true MUST succeed and persist risk_ack_at.
	unofficial, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindExternalPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportReverseWS,
		Slug:          "wx-unofficial-bridge",
		Name:          "Community Unofficial Bridge",
		RiskLevel:     RiskUnofficialBridge,
		RiskAck:       true,
		Credentials:   map[string]any{"bridge_token": "super-secret-bridge-token-9999"},
		WebhookSecret: "whsec_unofficial_9876543210",
		Enabled:       true,
	})
	if err != nil {
		t.Fatalf("create unofficial_bridge with risk_ack=true failed: %v", err)
	}
	if unofficial.RiskAckAt == nil {
		t.Fatal("expected risk_ack_at to be recorded in PostgreSQL")
	}
	if !unofficial.HasCredentials || !unofficial.HasWebhookSecret {
		t.Fatalf("expected masked secret flags true, got %+v", unofficial)
	}

	// 3. Verify external JSON representation NEVER contains plaintext secrets or raw ciphertext.
	marshaled, err := json.Marshal(unofficial)
	if err != nil {
		t.Fatalf("marshal Channel failed: %v", err)
	}
	jsonStr := string(marshaled)
	for _, leaked := range []string{"super-secret-bridge-token-9999", "whsec_unofficial_9876543210", "enc:v1:"} {
		if strings.Contains(jsonStr, leaked) {
			t.Fatalf("external Channel JSON leaked sensitive string %q: %s", leaked, jsonStr)
		}
	}

	// 4. Verify raw PostgreSQL columns are AES-256-GCM encrypted with row-level AAD.
	var rawCredEnc, rawWebhookEnc string
	if err := fx.pool.QueryRow(ctx, `
		SELECT credentials_enc, webhook_secret_enc
		FROM im_channels
		WHERE id = $1::uuid
	`, unofficial.ID).Scan(&rawCredEnc, &rawWebhookEnc); err != nil {
		t.Fatalf("query raw encrypted columns: %v", err)
	}
	if !strings.HasPrefix(rawCredEnc, platformcrypto.CiphertextPrefix) || !strings.HasPrefix(rawWebhookEnc, platformcrypto.CiphertextPrefix) {
		t.Fatalf("expected enc:v1: envelopes in DB, got cred=%q webhook=%q", rawCredEnc, rawWebhookEnc)
	}
	// Wrong row ID AAD must fail decryption!
	if _, err := fx.vault.DecryptSecret(rawCredEnc, platformcrypto.RowAAD("im_channels", uuid.NewString(), "credentials_enc")); err == nil {
		t.Fatal("expected wrong row ID AAD decryption to fail")
	}
	// Correct row ID AAD must succeed via GetSecrets.
	secrets, err := fx.store.GetSecrets(ctx, fx.orgID, unofficial.ID)
	if err != nil {
		t.Fatalf("GetSecrets failed: %v", err)
	}
	if secrets.WebhookSecret != "whsec_unofficial_9876543210" {
		t.Fatalf("decrypted webhook secret mismatch: got %q", secrets.WebhookSecret)
	}
	if secrets.Credentials["bridge_token"] != "super-secret-bridge-token-9999" {
		t.Fatalf("decrypted credentials mismatch: %+v", secrets.Credentials)
	}

	// 5. Creating official_api builtin channel and attempting to escalate risk_level to unofficial_bridge without risk_ack fails.
	feishuCh, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:       fx.orgID,
		Kind:        KindOfficialBuiltin,
		Driver:      DriverFeishuLarkWS,
		Transport:   TransportBuiltin,
		Slug:        "feishu-hq",
		Name:        "Feishu HQ",
		Credentials: map[string]any{"app_id": "cli_123", "app_secret": "fs_secret_abc"},
		Enabled:     true,
	})
	if err != nil {
		t.Fatalf("create feishu builtin channel failed: %v", err)
	}
	unofficialRisk := RiskUnofficialBridge
	if _, err := fx.store.Update(ctx, UpdateChannelInput{
		OrgID:     fx.orgID,
		ID:        feishuCh.ID,
		RiskLevel: &unofficialRisk,
	}); !errors.Is(err, ErrRiskAckRequired) {
		t.Fatalf("expected ErrRiskAckRequired on update to unofficial_bridge without ack, got %v", err)
	}

	// 6. List, Update, and Delete checks.
	newName := "Feishu HQ Updated"
	updated, err := fx.store.Update(ctx, UpdateChannelInput{
		OrgID: fx.orgID,
		ID:    feishuCh.ID,
		Name:  &newName,
	})
	if err != nil || updated.Name != newName {
		t.Fatalf("update channel failed: ch=%+v err=%v", updated, err)
	}
	list, err := fx.store.List(ctx, fx.orgID)
	if err != nil || len(list) != 2 {
		t.Fatalf("expected 2 channels in List, got len=%d err=%v", len(list), err)
	}
	if err := fx.store.Delete(ctx, fx.orgID, feishuCh.ID); err != nil {
		t.Fatalf("delete channel failed: %v", err)
	}
	if _, err := fx.store.Get(ctx, fx.orgID, feishuCh.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}

// --- Unified Service End-to-End Tests (Reverse WS + HMAC Webhook + Broadcast + Decider + InboundSink) ---

type stubDecider struct {
	mu      sync.Mutex
	calls   []string
	status  map[string]string
	lastCtx struct {
		shortID  string
		actor    string
		decision string
		note     string
	}
}

func (d *stubDecider) DecideByShortID(_ context.Context, shortID, actor, decision, note string) (ApprovalDecisionResult, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.status == nil {
		d.status = make(map[string]string)
	}
	d.calls = append(d.calls, shortID+":"+decision)
	d.status[shortID] = decision
	d.lastCtx.shortID = shortID
	d.lastCtx.actor = actor
	d.lastCtx.decision = decision
	d.lastCtx.note = note
	return ApprovalDecisionResult{
		ApprovalID:   "00000000-0000-0000-0000-" + shortID,
		Status:       decision,
		DecidedBy:    actor,
		DecisionNote: note,
	}, nil
}

type stubInboundSink struct {
	mu      sync.Mutex
	records []InboundRecordInput
}

func (s *stubInboundSink) RecordInbound(_ context.Context, in InboundRecordInput) (InboundRecordResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records = append(s.records, in)
	uris := make([]string, 0, len(in.Attachments))
	for _, att := range in.Attachments {
		uris = append(uris, "fdb://"+in.SpaceSlug+"/vfs/file/"+att.FileName)
	}
	return InboundRecordResult{
		ConversationID: "conv-" + in.ExternalThreadKey,
		MessageSeq:     int64(len(s.records)),
		AttachmentURIs: uris,
	}, nil
}

func TestService_EndToEnd_Broadcast_ReverseWS_500msAck_UpdateCard_AndWebhook(t *testing.T) {
	fx := openPGChannelFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Seed an enabled Mode A Reverse WS plugin + Mode B Webhook plugin in PG17.
	const tgSecret = "whsec_telegram_plugin_live_001"
	const slackSecret = "whsec_slack_webhook_live_002"
	tgCh, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportReverseWS,
		Slug:          "telegram-bot",
		Name:          "Telegram Official Plugin",
		WebhookSecret: tgSecret,
		Enabled:       true,
	})
	if err != nil {
		t.Fatalf("seed telegram-bot channel: %v", err)
	}
	_, err = fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportWebhook,
		Slug:          "slack-webhook",
		Name:          "Slack Official Webhook Plugin",
		WebhookSecret: slackSecret,
		Enabled:       true,
	})
	if err != nil {
		t.Fatalf("seed slack-webhook channel: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	decider := &stubDecider{}
	sink := &stubInboundSink{}

	svc := NewService(ServiceConfig{
		Store:           fx.store,
		EventBus:        bus,
		InboundSink:     sink,
		ApprovalDecider: decider,
		PublicBaseURL:   "https://fdbase.local",
		PWASignSecret:   "pwa-secret-key-001",
		DefaultSpace:    "sales-ops",
	})
	defer func() { _ = svc.Hub().Close() }()

	// Seed enabled Mode A Reverse WS plugins (feishu, email) alongside telegram-bot in PG17.
	const feishuSecret = "whsec_feishu_plugin_live_003"
	const emailSecret = "whsec_email_plugin_live_004"
	if _, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportReverseWS,
		Slug:          "channel-feishu",
		Name:          "Feishu Official Plugin",
		WebhookSecret: feishuSecret,
		Enabled:       true,
	}); err != nil {
		t.Fatalf("seed channel-feishu: %v", err)
	}
	if _, err := fx.store.Create(ctx, CreateChannelInput{
		OrgID:         fx.orgID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportReverseWS,
		Slug:          "channel-email",
		Name:          "Email Official Plugin",
		WebhookSecret: emailSecret,
		Enabled:       true,
	}); err != nil {
		t.Fatalf("seed channel-email: %v", err)
	}

	// Connect 2 additional Reverse WS plugins (feishu NativeCard + email PlaintextCommand) alongside telegram-bot.
	_ = startMockReverseWSPluginWithToken(t, svc, "channel-feishu", "oc_sales", []string{"reverse_ws", "jsonrpc_2_0", "native_card", "buttons", "update"}, "", feishuSecret)
	emailPlug := startMockReverseWSPluginWithToken(t, svc, "channel-email", "ceo@corp.local", []string{"reverse_ws", "jsonrpc_2_0", "plaintext_command"}, "", emailSecret)

	// Start real HTTP server hosting Service.AcceptPluginWS on unified /api/v1/ext/channels/{slug}/ws.
	wsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = svc.AcceptPluginWS(w, r, slug)
	}))
	defer wsServer.Close()

	// Connect real external Reverse WS plugin using encrypted DB webhook_secret via X-FDBase-Plugin-Token.
	client, err := dialChannelTestWSClient(ctx, wsServer.URL+"/api/v1/ext/channels/telegram-bot/ws", http.Header{
		bridge.HeaderPluginToken: []string{tgSecret},
	})
	if err != nil {
		t.Fatalf("dialChannelTestWSClient failed: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Plugin announces channel.register with InlineButtons + Update capabilities.
	regResp, err := client.CallRPC(ctx, "reg-1", bridge.MethodChannelRegister, bridge.ChannelRegisterParams{
		Slug:         "telegram-bot",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "inline_buttons", "buttons", "update"},
		Adapters:     []string{"telegram"},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("expected channel.register OK, got resp=%+v err=%v", regResp, err)
	}

	// Verify TestChannel probes live channel.health over Reverse WS.
	healthDone := make(chan ChannelTestResult, 1)
	healthErrCh := make(chan error, 1)
	go func() {
		r, e := svc.TestChannel(ctx, fx.orgID, tgCh.ID)
		healthDone <- r
		healthErrCh <- e
	}()
	hReq, err := client.ReadRPC(ctx)
	if err != nil || hReq.Method != bridge.MethodChannelHealth {
		t.Fatalf("expected channel.health RPC during TestChannel, got %+v err=%v", hReq, err)
	}
	if err := client.RespondResult(ctx, hReq.ID, bridge.ChannelHealthResult{
		OK:      true,
		Slug:    "telegram-bot",
		Version: "0.3.0",
	}); err != nil {
		t.Fatalf("respond channel.health: %v", err)
	}
	if err := <-healthErrCh; err != nil {
		t.Fatalf("TestChannel failed: %v", err)
	}
	if hRes := <-healthDone; !hRes.OK || !hRes.Connected || hRes.Status != "connected" {
		t.Fatalf("expected healthy connected TestChannel result, got %+v", hRes)
	}

	// Broadcast approval card across Feishu (NativeCard), Email (PlaintextCommand), and Telegram Reverse WS (InlineButtons)!
	shortID := "a1b2c3d4e5f6"
	card := &extsdk.AbstractCardIR{
		CardID:  "apv_" + shortID,
		Title:   "Approve PO-9988 Discount",
		Summary: "Discount 18% requested for Acme GmbH.",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "apv:ok:" + shortID},
			{ID: "reject", Label: "Reject", Style: "danger", CallbackToken: "apv:no:" + shortID},
		},
		FallbackText: "Approve PO-9988? Reply /批准 " + shortID,
		FallbackURL:  "https://fdbase.local/approvals/" + shortID,
	}

	// Run BroadcastApprovalCard concurrently while Reverse WS plugin answers channel.outbound.
	bcastResCh := make(chan []BroadcastResult, 1)
	bcastErrCh := make(chan error, 1)
	go func() {
		r, e := svc.BroadcastApprovalCard(ctx, card)
		bcastResCh <- r
		bcastErrCh <- e
	}()

	// Reverse WS plugin receives channel.outbound and responds with external_message_id.
	outReq, err := client.ReadRPC(ctx)
	if err != nil || outReq.Method != bridge.MethodChannelOutbound {
		t.Fatalf("expected channel.outbound on Reverse WS, got %+v err=%v", outReq, err)
	}
	if err := client.RespondResult(ctx, outReq.ID, bridge.ChannelOutboundResult{
		OK:                true,
		ExternalMessageID: "tg-msg-88",
	}); err != nil {
		t.Fatalf("respond channel.outbound: %v", err)
	}

	if err := <-bcastErrCh; err != nil {
		t.Fatalf("BroadcastApprovalCard failed: %v", err)
	}
	results := <-bcastResCh
	if len(results) != 3 {
		t.Fatalf("expected 3 broadcast targets (channel-email, channel-feishu, telegram-bot), got %+v", results)
	}
	tiers := map[string]imcard.CardTier{}
	for _, r := range results {
		if !r.OK {
			t.Fatalf("broadcast target %s failed: %s", r.Slug, r.Error)
		}
		tiers[r.Slug] = r.Tier
	}
	if tiers["channel-feishu"] != imcard.TierNativeCard || tiers["telegram-bot"] != imcard.TierInlineButtons || tiers["channel-email"] != imcard.TierPlaintextCommand {
		t.Fatalf("unexpected 3-tier degradation mapping: %+v", tiers)
	}

	// Email Reverse WS plugin must have received plaintext "/批准" command + signed PWA URL.
	emailSent := emailPlug.snapshot()
	if len(emailSent) != 1 || !strings.Contains(emailSent[0].Text, "/批准 "+shortID) || !strings.Contains(emailSent[0].Text, "sig=") {
		t.Fatalf("expected email approval with /批准 and signed PWA URL, got %+v", emailSent)
	}

	// Reverse WS plugin sends channel.inbound (button click) -> MUST get JSON-RPC result < 500ms AND receive terminal channel.outbound!
	clickStart := time.Now()
	rawClick, _ := json.Marshal(map[string]any{
		"event_type":          EventTypeCardAction,
		"adapter":             "telegram",
		"delivery_id":         "tg-approve-1",
		"card_id":             card.CardID,
		"action_id":           "approve",
		"callback_token":      "apv:ok:" + shortID,
		"external_message_id": "tg-msg-88",
		"note":                "LGTM from mobile",
	})
	if err := client.SendRequest(ctx, "in-click-1", bridge.MethodChannelInbound, bridge.ChannelInboundParams{
		ChannelID:        tgCh.ID,
		ExternalThreadID: "tg-dm-boss",
		ExternalUserID:   "tg:boss_01",
		SenderName:       "Boss",
		Text:             "approve",
		RawEvent:         rawClick,
	}); err != nil {
		t.Fatalf("send channel.inbound card action: %v", err)
	}

	inResp, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read channel.inbound response: %v", err)
	}
	elapsed := time.Since(clickStart)
	if inResp.Error != nil {
		t.Fatalf("unexpected channel.inbound RPC error: %v", inResp.Error)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("channel.inbound response exceeded 500ms SLA: %s", elapsed)
	}
	var inRes bridge.ChannelInboundResult
	_ = json.Unmarshal(inResp.Result, &inRes)
	if !inRes.OK || inRes.Status != "decided" {
		t.Fatalf("expected decided channel.inbound result, got %+v", inRes)
	}

	// Terminal card update must arrive via channel.outbound on Reverse WS AND patch Feishu native card!
	updReq, err := client.ReadRPC(ctx)
	if err != nil || updReq.Method != bridge.MethodChannelOutbound {
		t.Fatalf("expected terminal channel.outbound after inbound ack, got %+v err=%v", updReq, err)
	}
	var updParams bridge.ChannelOutboundParams
	_ = json.Unmarshal(updReq.Params, &updParams)
	if updParams.Card == nil || len(updParams.Card.Actions) != 0 || updParams.ReplyTo != "tg-msg-88" {
		t.Fatalf("expected terminal card with zero buttons and reply_to=tg-msg-88, got %+v", updParams)
	}
	_ = client.RespondResult(ctx, updReq.ID, bridge.ChannelOutboundResult{OK: true, ExternalMessageID: "tg-msg-89"})

	// Verify decider recorded the exact approval decision.
	decider.mu.Lock()
	if decider.lastCtx.shortID != shortID || decider.lastCtx.decision != "approved" || decider.lastCtx.actor != "tg:boss_01" {
		t.Fatalf("unexpected decider state: %+v", decider.lastCtx)
	}
	decider.mu.Unlock()

	// Mode B HMAC Webhook: inbound plaintext command "/驳回 <shortID>" + inbound file attachment!
	rejectBody, _ := json.Marshal(PluginEvent{
		DeliveryID:        "slack-dlv-1",
		Type:              EventTypeInboundMessage,
		ExternalThreadKey: "C01SALES",
		SenderHandle:      "U_FINANCE",
		ContentMarkdown:   "/驳回 ffff11112222 超出预算",
	})
	ts, sig := imcard.SignWebhookAt(slackSecret, time.Now().UTC(), rejectBody)
	whAck, err := svc.VerifyAndHandleWebhook(ctx, "slack-webhook", ts, sig, "slack-dlv-1", rejectBody)
	if err != nil {
		t.Fatalf("VerifyAndHandleWebhook plaintext reject failed: %v", err)
	}
	if !whAck.OK || whAck.Status != "decided" || whAck.Decision != "rejected" {
		t.Fatalf("expected decided/rejected ACK, got %+v", whAck)
	}
	// Duplicate webhook delivery must be blocked by HMAC verifier dedupe.
	if _, err := svc.VerifyAndHandleWebhook(ctx, "slack-webhook", ts, sig, "slack-dlv-1", rejectBody); !errors.Is(err, imcard.ErrDuplicateDelivery) {
		t.Fatalf("expected ErrDuplicateDelivery on redelivery, got %v", err)
	}

	// Seamless inbound message + attachment into Space VFS & unified conversations.
	inboundBody, _ := json.Marshal(PluginEvent{
		DeliveryID:        "slack-dlv-2",
		Type:              EventTypeInboundMessage,
		SpaceSlug:         "sales-ops",
		ExternalThreadKey: "C01SALES",
		ExternalMessageID: "17340001.0001",
		SenderHandle:      "U_SALES",
		SenderName:        "Bob Sales",
		ContentMarkdown:   "Attached customer RFQ spreadsheet.",
		Attachments: []bridge.InboundAttachment{
			{
				FileName:      "rfq.xlsx",
				MimeType:      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("xlsx-bytes")),
			},
		},
	})
	ts2, sig2 := imcard.SignWebhookAt(slackSecret, time.Now().UTC(), inboundBody)
	inAck, err := svc.VerifyAndHandleWebhook(ctx, "slack-webhook", ts2, sig2, "slack-dlv-2", inboundBody)
	if err != nil {
		t.Fatalf("VerifyAndHandleWebhook inbound attachment failed: %v", err)
	}
	if !inAck.OK || inAck.Status != "recorded" || len(inAck.AttachmentURIs) != 1 || inAck.AttachmentURIs[0] != "fdb://sales-ops/vfs/file/rfq.xlsx" {
		t.Fatalf("unexpected inbound recorded ACK: %+v", inAck)
	}
}

func TestService_MultiAdapterBroadcast_3TierDegradation_AndSourceDriverNormalization(t *testing.T) {
	// 1. Source driver normalization covers all 7 official adapters + custom plugin fallback.
	normCases := map[string]string{
		"dingtalk":               "dingtalk",
		"discord":                "discord",
		"slack":                  "slack",
		"telegram":               "telegram",
		"teams":                  "ms_teams",
		"ms-teams":               "ms_teams",
		"ms_teams":               "ms_teams",
		"channel-teams":          "ms_teams",
		"wechat-clawbot":         "wechat_clawbot",
		"channel-wechat-clawbot": "wechat_clawbot",
		"whatsapp-cloud":         "whatsapp_cloud",
		"channel-whatsapp-cloud": "whatsapp_cloud",
		"my-custom-im":           "plugin:my-custom-im",
	}
	for raw, want := range normCases {
		if got := normalizeConversationSourceDriver(raw, "channel-all"); got != want {
			t.Fatalf("normalizeConversationSourceDriver(%q) = %q, want %q", raw, got, want)
		}
	}

	// 2. Live multi-adapter (--adapter all) fan-out with per-adapter 3-tier degradation + inbound normalization.
	sink := &stubInboundSink{}
	decider := &stubDecider{}
	hub := bridge.NewReverseWSHub()
	defer func() { _ = hub.Close() }()

	svc := NewService(ServiceConfig{
		Hub:             hub,
		InboundSink:     sink,
		ApprovalDecider: decider,
		PublicBaseURL:   "https://fdbase.example.com",
		PWASignSecret:   "pwa-sign-key-multi-adapter",
		DefaultSpace:    "org-all",
	})

	wsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = svc.AcceptPluginWS(w, r, slug)
	}))
	defer wsServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	client, err := dialChannelTestWSClient(ctx, wsServer.URL+"/api/v1/ext/channels/channel-all/ws", nil)
	if err != nil {
		t.Fatalf("dial channel-all: %v", err)
	}
	defer func() { _ = client.Close() }()

	allAdapters := []string{"dingtalk", "discord", "slack", "teams", "telegram", "wechat-clawbot", "whatsapp-cloud"}
	regResp, err := client.CallRPC(ctx, "reg-all", bridge.MethodChannelRegister, bridge.ChannelRegisterParams{
		Slug:         "channel-all",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "native_card", "inline_buttons", "plaintext_command", "buttons", "update"},
		Adapters:     allAdapters,
		AdapterCapabilities: map[string][]string{
			"dingtalk":       {"native_card", "buttons", "update"},
			"discord":        {"native_card", "buttons", "update"},
			"slack":          {"native_card", "buttons", "update"},
			"teams":          {"native_card", "buttons", "update"},
			"telegram":       {"inline_buttons", "buttons", "update"},
			"whatsapp-cloud": {"inline_buttons", "buttons"},
			"wechat-clawbot": {"plaintext_command"},
		},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("register channel-all failed: resp=%+v err=%v", regResp, err)
	}

	const shortID = "123456abcdef"
	card := &extsdk.AbstractCardIR{
		CardID:  "apv_" + shortID,
		Title:   "Approve Multi-Adapter Test",
		Summary: "Check 7-adapter fan-out",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "apv:ok:" + shortID},
			{ID: "reject", Label: "Reject", Style: "danger", CallbackToken: "apv:no:" + shortID},
		},
		FallbackText: "Approve multi-adapter test",
	}

	bcastResCh := make(chan []BroadcastResult, 1)
	bcastErrCh := make(chan error, 1)
	go func() {
		res, err := svc.BroadcastApprovalCard(ctx, card)
		bcastResCh <- res
		bcastErrCh <- err
	}()

	seenChannelIDs := make(map[string]bool)
	for i := 0; i < len(allAdapters); i++ {
		req, err := client.ReadRPC(ctx)
		if err != nil || req.Method != bridge.MethodChannelOutbound {
			t.Fatalf("read outbound #%d: frame=%+v err=%v", i, req, err)
		}
		var p bridge.ChannelOutboundParams
		if err := json.Unmarshal(req.Params, &p); err != nil {
			t.Fatalf("unmarshal outbound #%d: %v", i, err)
		}
		if p.ChannelID == "" {
			t.Fatalf("outbound #%d missing ChannelID for multi-adapter routing", i)
		}
		seenChannelIDs[p.ChannelID] = true
		if err := client.RespondResult(ctx, req.ID, bridge.ChannelOutboundResult{
			OK:                true,
			ExternalMessageID: "ext-" + p.ChannelID,
			Adapter:           p.ChannelID,
		}); err != nil {
			t.Fatalf("respond outbound #%d: %v", i, err)
		}
	}

	if err := <-bcastErrCh; err != nil {
		t.Fatalf("BroadcastApprovalCard failed: %v", err)
	}
	results := <-bcastResCh
	if len(results) != 7 {
		t.Fatalf("expected 7 broadcast results from channel-all, got %d: %+v", len(results), results)
	}
	tierBySlug := make(map[string]imcard.CardTier, len(results))
	for _, r := range results {
		if !r.OK {
			t.Fatalf("broadcast target %s failed: %s", r.Slug, r.Error)
		}
		tierBySlug[r.Slug] = r.Tier
	}
	if tierBySlug["channel-slack"] != imcard.TierNativeCard ||
		tierBySlug["channel-telegram"] != imcard.TierInlineButtons ||
		tierBySlug["channel-whatsapp-cloud"] != imcard.TierInlineButtons ||
		tierBySlug["channel-wechat-clawbot"] != imcard.TierPlaintextCommand {
		t.Fatalf("unexpected 3-tier mapping across channel-all: %+v", tierBySlug)
	}
	for _, adp := range allAdapters {
		if !seenChannelIDs[adp] {
			t.Fatalf("expected outbound ChannelID=%q to be dispatched, got %+v", adp, seenChannelIDs)
		}
	}

	// 3. Targeted SendCardToChannel("channel-whatsapp-cloud") routes via channel-all with ChannelID set.
	targetErrCh := make(chan error, 1)
	go func() {
		res, err := svc.SendCardToChannel(ctx, "", "channel-whatsapp-cloud", "8613800138000", card)
		if err != nil {
			targetErrCh <- err
			return
		}
		if !res.OK || res.Tier != imcard.TierInlineButtons {
			targetErrCh <- fmt.Errorf("unexpected targeted result: %+v", res)
			return
		}
		targetErrCh <- nil
	}()
	tReq, err := client.ReadRPC(ctx)
	if err != nil || tReq.Method != bridge.MethodChannelOutbound {
		t.Fatalf("expected targeted outbound, got %+v err=%v", tReq, err)
	}
	var tp bridge.ChannelOutboundParams
	_ = json.Unmarshal(tReq.Params, &tp)
	if tp.ChannelID != "channel-whatsapp-cloud" || tp.Target != "8613800138000" {
		t.Fatalf("unexpected targeted outbound params: %+v", tp)
	}
	_ = client.RespondResult(ctx, tReq.ID, bridge.ChannelOutboundResult{OK: true, ExternalMessageID: "wamid-targeted"})
	if err := <-targetErrCh; err != nil {
		t.Fatalf("SendCardToChannel via channel-all failed: %v", err)
	}

	// 4. Inbound messages from wechat-clawbot, whatsapp-cloud, teams normalize SourceDriver cleanly for PG17 CHECK.
	for idx, tc := range []struct {
		adapter    string
		wantDriver string
	}{
		{"wechat-clawbot", "wechat_clawbot"},
		{"whatsapp-cloud", "whatsapp_cloud"},
		{"teams", "ms_teams"},
	} {
		rawEv, _ := json.Marshal(map[string]any{
			"event_type":  EventTypeInboundMessage,
			"adapter":     tc.adapter,
			"delivery_id": fmt.Sprintf("dlv-norm-%d", idx),
		})
		resp, err := client.CallRPC(ctx, fmt.Sprintf("in-norm-%d", idx), bridge.MethodChannelInbound, bridge.ChannelInboundParams{
			ChannelID:        tc.adapter,
			ExternalThreadID: "thread-" + tc.adapter,
			ExternalUserID:   tc.adapter + ":u1",
			SenderName:       "User " + tc.adapter,
			Text:             "hello from " + tc.adapter,
			RawEvent:         rawEv,
		})
		if err != nil || resp.Error != nil {
			t.Fatalf("inbound %s failed: resp=%+v err=%v", tc.adapter, resp, err)
		}
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if len(sink.records) != 3 {
		t.Fatalf("expected 3 inbound records, got %d", len(sink.records))
	}
	if sink.records[0].SourceDriver != "wechat_clawbot" ||
		sink.records[1].SourceDriver != "whatsapp_cloud" ||
		sink.records[2].SourceDriver != "ms_teams" {
		t.Fatalf("unexpected normalized SourceDrivers: %q, %q, %q",
			sink.records[0].SourceDriver, sink.records[1].SourceDriver, sink.records[2].SourceDriver)
	}
}
