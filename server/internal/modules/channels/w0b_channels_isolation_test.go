package channels

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type spyTenantInboundSink struct {
	mu      sync.Mutex
	records []InboundRecordInput
}

func (s *spyTenantInboundSink) RecordInbound(_ context.Context, in InboundRecordInput) (InboundRecordResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records = append(s.records, in)
	return InboundRecordResult{
		ConversationID: uuid.NewString(),
		MessageSeq:     int64(len(s.records)),
	}, nil
}

func TestW0B_MultiTenantSameSlugWebhookIsolation_AndPGPersistentDedupe(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("channels.Migrate: %v", err)
	}
	store := NewStore(tk.Pool, tk.Vault)
	orgAID := tk.Org.ID

	// Seed a second independent tenant organization with the EXACT SAME channel slug ("slack-bot")!
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	var orgBID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, "ch-test-orgb-"+suffix, "Channels Test Org B "+suffix).Scan(&orgBID); err != nil {
		t.Fatalf("seed orgB: %v", err)
	}

	secretA := "tenant-a-hmac-secret-111111"
	secretB := "tenant-b-hmac-secret-222222"

	chA, err := store.Create(ctx, CreateChannelInput{
		OrgID:         orgAID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportWebhook,
		Slug:          "slack-bot",
		Name:          "Tenant A Slack",
		WebhookSecret: secretA,
		Enabled:       true,
	})
	if err != nil {
		t.Fatalf("create chA: %v", err)
	}

	// Create chB AFTER chA (so previously `ORDER BY enabled DESC, updated_at DESC LIMIT 1` hijacked chA -> chB!).
	time.Sleep(5 * time.Millisecond)
	chB, err := store.Create(ctx, CreateChannelInput{
		OrgID:         orgBID,
		Kind:          KindOfficialPlugin,
		Driver:        DriverPlugin,
		Transport:     TransportWebhook,
		Slug:          "slack-bot",
		Name:          "Tenant B Slack",
		WebhookSecret: secretB,
		Enabled:       true,
	})
	if err != nil {
		t.Fatalf("create chB: %v", err)
	}

	sink := &spyTenantInboundSink{}
	svcReplica1 := NewService(ServiceConfig{
		Store:       store,
		InboundSink: sink,
	})
	svcReplica2 := NewService(ServiceConfig{
		Store:       store,
		InboundSink: sink,
	})

	now := time.Now().UTC()
	sign := func(secret string, body []byte) (string, string) {
		return imcard.SignWebhookAt(secret, now, body)
	}

	// 1. Tenant A's signed webhook MUST verify against secretA (not fail against newer chB) AND route strictly to Tenant A's OrgID + ChannelID!
	bodyA, _ := json.Marshal(PluginEvent{
		Type:            EventTypeInboundMessage,
		SenderHandle:    "alice",
		ContentMarkdown: "hello from tenant A",
	})
	tsA, sigA := sign(secretA, bodyA)
	ackA, err := svcReplica1.VerifyAndHandleWebhook(ctx, "slack-bot", tsA, sigA, "deliv-shared-1", bodyA)
	if err != nil || ackA.Status != "recorded" {
		t.Fatalf("Tenant A webhook failed when Tenant B had newer identical slug: ack=%+v err=%v", ackA, err)
	}

	// 2. Tenant B's signed webhook WITH THE SAME delivery_id ("deliv-shared-1") MUST NOT be suppressed by Tenant A's dedupe key,
	//    and MUST route strictly to Tenant B's OrgID + ChannelID!
	bodyB, _ := json.Marshal(PluginEvent{
		Type:            EventTypeInboundMessage,
		SenderHandle:    "bob",
		ContentMarkdown: "hello from tenant B",
	})
	tsB, sigB := sign(secretB, bodyB)
	ackB, err := svcReplica1.VerifyAndHandleWebhook(ctx, "slack-bot", tsB, sigB, "deliv-shared-1", bodyB)
	if err != nil || ackB.Status != "recorded" {
		t.Fatalf("Tenant B webhook failed: ack=%+v err=%v", ackB, err)
	}

	if len(sink.records) != 2 {
		t.Fatalf("expected 2 isolated inbound records, got %d", len(sink.records))
	}
	if sink.records[0].OrgID != orgAID || sink.records[0].ChannelID != chA.ID {
		t.Fatalf("CROSS-TENANT LEAK on Tenant A event: got org=%s ch=%s, want org=%s ch=%s",
			sink.records[0].OrgID, sink.records[0].ChannelID, orgAID, chA.ID)
	}
	if sink.records[1].OrgID != orgBID || sink.records[1].ChannelID != chB.ID {
		t.Fatalf("CROSS-TENANT LEAK on Tenant B event: got org=%s ch=%s, want org=%s ch=%s",
			sink.records[1].OrgID, sink.records[1].ChannelID, orgBID, chB.ID)
	}

	// 3. Replaying Tenant A's "deliv-shared-1" on a DIFFERENT replica (`svcReplica2` with empty RAM map!)
	//    MUST be deduplicated by PostgreSQL `im_channels.inbound_dedupe`!
	ackReplay, err := svcReplica2.VerifyAndHandleWebhook(ctx, "slack-bot", tsA, sigA, "deliv-shared-1", bodyA)
	if err != nil || ackReplay.Status != "duplicate" {
		t.Fatalf("expected cross-replica PG deduplication (status=duplicate), got ack=%+v err=%v", ackReplay, err)
	}
	if len(sink.records) != 2 {
		t.Fatalf("duplicate replay across replica recorded extra sink entry: %d", len(sink.records))
	}
}

func TestW0B_StreamingInboundAttachmentCap_RejectsOversizedBase64(t *testing.T) {
	// 26 MiB payload (> MaxInboundAttachmentBytes = 25 MiB) must be rejected cleanly.
	oversized := strings.Repeat("A", int((MaxInboundAttachmentBytes+1024)*4/3)+8)
	_, err := decodeInboundAttachments([]bridge.InboundAttachment{{
		FileName:      "huge.bin",
		MimeType:      "application/octet-stream",
		ContentBase64: oversized,
	}})
	if err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("expected oversized attachment rejected, got err=%v", err)
	}

	// Valid small payload still decodes accurately via streaming base64.NewDecoder.
	validPayload := "streaming-base64-ok"
	decoded, err := decodeInboundAttachments([]bridge.InboundAttachment{{
		FileName:      "note.txt",
		MimeType:      "text/plain",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(validPayload)),
	}})
	if err != nil || len(decoded) != 1 || string(decoded[0].Content) != validPayload {
		t.Fatalf("unexpected valid decode result: %+v err=%v", fmt.Sprintf("%v", decoded), err)
	}
}
