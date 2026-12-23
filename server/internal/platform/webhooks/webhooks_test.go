package webhooks

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

func TestComputeHMAC_InteropsWithCryptoVerify(t *testing.T) {
	secret := "whsec_0123456789abcdef0123456789abcdef"
	now := time.Now().UTC()
	ts := strconv.FormatInt(now.Unix(), 10)
	body := []byte(`{"event":"order.created","id":"ord_42"}`)

	sig := ComputeHMAC(secret, ts, body)
	if !strings.HasPrefix(sig, "v1=") {
		t.Fatalf("expected v1= prefix, got %q", sig)
	}
	if err := crypto.VerifyWebhookHMAC(secret, ts, sig, body, "v1=", false, now, 5*time.Minute); err != nil {
		t.Fatalf("expected crypto.VerifyWebhookHMAC to accept signature: %v", err)
	}
	if err := crypto.VerifyWebhookHMAC(secret, ts, sig, []byte(`{"tampered":true}`), "v1=", false, now, 5*time.Minute); err == nil {
		t.Fatalf("expected tampered body to fail HMAC verification")
	}
}

func TestValidateURL_DefaultStrictSSRFPolicy(t *testing.T) {
	svc := NewService(Config{})

	blocked := []string{
		"http://127.0.0.1:8080/hook",
		"http://localhost/hook",
		"http://[::1]:8080/hook",
		"http://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://100.100.100.200/latest/meta-data/",
		"http://10.0.0.5/internal",
		"http://192.168.1.10/internal",
		"http://172.16.0.10/internal",
		"http://0x7f000001/obfuscated",
		"http://2130706433/decimal-loopback",
		"https://billing.svc.internal/webhook",
	}
	for _, raw := range blocked {
		_, err := svc.ValidateURL(raw)
		if !errors.Is(err, ErrSSRFBlocked) || !netsec.IsSSRFBlocked(err) {
			t.Errorf("ValidateURL(%q) = %v; want ErrSSRFBlocked + netsec.ErrSSRFBlocked", raw, err)
		}
	}

	invalid := []string{
		"",
		"ftp://example.com/hook",
		"javascript:alert(1)",
		"https://user:pass@example.com/hook",
		"https:///missing-host",
	}
	for _, raw := range invalid {
		_, err := svc.ValidateURL(raw)
		if !errors.Is(err, ErrInvalidInput) {
			t.Errorf("ValidateURL(%q) = %v; want ErrInvalidInput", raw, err)
		}
	}

	if got, err := svc.ValidateURL(" https://hooks.example.com/v1/events "); err != nil || got != "https://hooks.example.com/v1/events" {
		t.Fatalf("ValidateURL public https failed: got=%q err=%v", got, err)
	}
}

func TestValidateURL_AllowLoopbackStillBlocksMetadataAndPrivateLAN(t *testing.T) {
	svc := NewService(Config{AllowLoopback: true})

	if _, err := svc.ValidateURL("http://127.0.0.1:18080/hook"); err != nil {
		t.Fatalf("expected loopback allowed when AllowLoopback=true, got %v", err)
	}
	for _, blocked := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"http://metadata.google.internal/",
	} {
		if _, err := svc.ValidateURL(blocked); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("expected %q blocked even with AllowLoopback=true, got %v", blocked, err)
		}
	}
}

func TestNormalizeEventsAndTruncatePreview(t *testing.T) {
	if got := normalizeWebhookEvents(nil); len(got) != 1 || got[0] != "*" {
		t.Fatalf("expected default wildcard event, got %v", got)
	}
	got := normalizeWebhookEvents([]string{" a ", "", "b", "a"})
	if len(got) != 2 || got[0] != "a" || got[1] != "b" {
		t.Fatalf("unexpected normalized events: %v", got)
	}
	if trunc := truncatePreview("abcdef", 4); trunc != "abcd...(truncated)" {
		t.Fatalf("unexpected truncated preview: %q", trunc)
	}
	if keep := truncatePreview("abcd", 4); keep != "abcd" {
		t.Fatalf("unexpected untruncated preview: %q", keep)
	}
}

func TestService_DNSRebindingBlockedAtDialTime(t *testing.T) {
	rebindPolicy := netsec.Policy{
		DisableProxy: true,
		LookupNetIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if host == "rebind.example.com" {
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			}
			return nil, fmt.Errorf("unexpected host %s", host)
		},
	}
	svc := NewService(Config{Policy: &rebindPolicy, Timeout: 2 * time.Second})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://rebind.example.com/hook", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	resp, err := svc.httpClient.Do(req)
	if resp != nil {
		resp.Body.Close()
	}
	if !netsec.IsSSRFBlocked(err) {
		t.Fatalf("expected DNS rebinding to metadata IP to be blocked with netsec.ErrSSRFBlocked, got %v", err)
	}
}

func openWebhooksTestPG(t *testing.T) (*pgxpool.Pool, *crypto.Vault, string) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 webhooks test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_webhooks_test_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	// Minimal standalone schema for platform/webhooks (zero dependency on internal/storage or modules).
	const ddl = `
		CREATE TABLE webhook_endpoints (
			id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id             UUID NOT NULL,
			space_id           UUID,
			name               TEXT NOT NULL DEFAULT '',
			url                TEXT NOT NULL,
			events             TEXT[] NOT NULL DEFAULT '{}',
			signing_secret_enc TEXT NOT NULL DEFAULT '',
			description        TEXT NOT NULL DEFAULT '',
			enabled            BOOLEAN NOT NULL DEFAULT true,
			created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE TABLE webhook_deliveries (
			id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id                UUID NOT NULL,
			endpoint_id           UUID REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
			direction             TEXT NOT NULL DEFAULT 'outbound' CHECK (direction IN ('outbound', 'inbound')),
			source_kind           TEXT NOT NULL DEFAULT 'event_subscription',
			source_id             TEXT NOT NULL DEFAULT '',
			event_type            TEXT NOT NULL DEFAULT '',
			target_url            TEXT NOT NULL DEFAULT '',
			request_headers_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
			request_body_preview  TEXT NOT NULL DEFAULT '',
			response_status       INT NOT NULL DEFAULT 0,
			response_body_preview TEXT NOT NULL DEFAULT '',
			duration_ms           INT NOT NULL DEFAULT 0,
			attempt               INT NOT NULL DEFAULT 1,
			status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
			error                 TEXT NOT NULL DEFAULT '',
			replayed_from_id      UUID REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
			created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
		);
	`
	if _, err := pool.Exec(ctx, ddl); err != nil {
		t.Fatalf("init webhook tables: %v", err)
	}

	var mk [32]byte
	_, _ = rand.Read(mk[:])
	vault, err := crypto.NewVault(crypto.VaultConfig{MasterKey: hex.EncodeToString(mk[:])})
	if err != nil {
		t.Fatalf("crypto.NewVault: %v", err)
	}

	return pool, vault, uuid.NewString()
}

func TestPG17_WebhooksLifecycleHMACSSRFAndReplay(t *testing.T) {
	pool, vault, orgID := openWebhooksTestPG(t)
	ctx := context.Background()

	// Strict service rejects loopback endpoint creation.
	strictSvc := NewService(Config{Pool: pool, Vault: vault})
	if _, err := strictSvc.CreateEndpoint(ctx, CreateEndpointInput{
		OrgID: orgID,
		URL:   "http://127.0.0.1:9999/hook",
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected strict service to reject loopback webhook with ErrSSRFBlocked, got %v", err)
	}

	// Receiver server on loopback.
	var hits atomic.Int32
	var lastSig, lastTS, lastBody, lastEvent atomic.Value
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		hits.Add(1)
		lastSig.Store(r.Header.Get("X-FDBase-Signature"))
		lastTS.Store(r.Header.Get("X-FDBase-Timestamp"))
		lastEvent.Store(r.Header.Get("X-FDBase-Event"))
		lastBody.Store(string(body))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer receiver.Close()

	svc := NewService(Config{Pool: pool, Vault: vault, AllowLoopback: true})

	// 1. Create endpoint
	created, err := svc.CreateEndpoint(ctx, CreateEndpointInput{
		OrgID:       orgID,
		Name:        "Order Hook",
		URL:         receiver.URL,
		Events:      []string{"order.created", "order.created", "  "},
		Description: "test endpoint",
	})
	if err != nil {
		t.Fatalf("CreateEndpoint failed: %v", err)
	}
	if !strings.HasPrefix(created.SigningSecret, webhookSecretPrefix) || !created.HasSigningSecret {
		t.Fatalf("expected signing secret with prefix %q, got %+v", webhookSecretPrefix, created)
	}
	if len(created.Events) != 1 || created.Events[0] != "order.created" {
		t.Fatalf("expected normalized events, got %v", created.Events)
	}

	// 2. List & Update endpoint
	list, err := svc.ListEndpoints(ctx, orgID)
	if err != nil || len(list) != 1 || list[0].ID != created.ID {
		t.Fatalf("ListEndpoints failed: len=%d err=%v", len(list), err)
	}
	newName := "Order Hook v2"
	updated, err := svc.UpdateEndpoint(ctx, orgID, created.ID, UpdateEndpointInput{Name: &newName})
	if err != nil || updated.Name != newName {
		t.Fatalf("UpdateEndpoint failed: updated=%+v err=%v", updated, err)
	}

	// 3. TestEndpoint -> signed delivery & HMAC verification
	del, err := svc.TestEndpoint(ctx, orgID, created.ID, map[string]any{"probe": "ok"})
	if err != nil {
		t.Fatalf("TestEndpoint failed: %v", err)
	}
	if del.Status != "succeeded" || del.ResponseStatus != 200 || hits.Load() != 1 {
		t.Fatalf("unexpected test delivery: %+v hits=%d", del, hits.Load())
	}
	sig, _ := lastSig.Load().(string)
	ts, _ := lastTS.Load().(string)
	bodyStr, _ := lastBody.Load().(string)
	if err := crypto.VerifyWebhookHMAC(created.SigningSecret, ts, sig, []byte(bodyStr), "v1=", false, time.Now().UTC(), 5*time.Minute); err != nil {
		t.Fatalf("VerifyWebhookHMAC failed on delivered webhook: %v", err)
	}

	// 4. ReplayDelivery
	replayed, err := svc.ReplayDelivery(ctx, orgID, del.ID)
	if err != nil {
		t.Fatalf("ReplayDelivery failed: %v", err)
	}
	if replayed.Status != "succeeded" || replayed.ReplayedFromID != del.ID || hits.Load() != 2 {
		t.Fatalf("unexpected replay delivery: %+v hits=%d", replayed, hits.Load())
	}

	// 5. Strict service replaying existing loopback endpoint records failed SSRF audit without dialing
	blockedDel, err := strictSvc.ReplayDelivery(ctx, orgID, del.ID)
	if err != nil {
		t.Fatalf("strictSvc.ReplayDelivery returned unexpected error: %v", err)
	}
	if blockedDel.Status != "failed" || !strings.Contains(blockedDel.Error, "ssrf blocked") || hits.Load() != 2 {
		t.Fatalf("expected strict service to block loopback delivery without hitting receiver: del=%+v hits=%d", blockedDel, hits.Load())
	}

	// 6. Record inbound delivery & verify inbound cannot be replayed
	inbound, err := svc.RecordDelivery(ctx, RecordDeliveryInput{
		OrgID:              orgID,
		Direction:          "inbound",
		SourceKind:         "workflow_trigger",
		EventType:          "hook.received",
		TargetURL:          "/api/v1/workflows/hooks/test",
		RequestBodyPreview: `{"hello":"world"}`,
		Status:             "succeeded",
	})
	if err != nil {
		t.Fatalf("RecordDelivery inbound failed: %v", err)
	}
	if _, err := svc.ReplayDelivery(ctx, orgID, inbound.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput replaying inbound delivery, got %v", err)
	}

	// 7. ListDeliveries with filters
	deliveries, err := svc.ListDeliveries(ctx, ListDeliveriesFilter{OrgID: orgID, EndpointID: created.ID})
	if err != nil || len(deliveries) != 3 {
		t.Fatalf("expected 3 deliveries for endpoint, got %d err=%v", len(deliveries), err)
	}

	// 8. Rotate secret & verify new signature
	rotated, err := svc.RotateEndpointSecret(ctx, orgID, created.ID)
	if err != nil || rotated.SigningSecret == created.SigningSecret || !strings.HasPrefix(rotated.SigningSecret, webhookSecretPrefix) {
		t.Fatalf("RotateEndpointSecret failed: rotated=%+v err=%v", rotated, err)
	}
	if _, err := svc.TestEndpoint(ctx, orgID, created.ID, map[string]any{"after_rotate": true}); err != nil {
		t.Fatalf("TestEndpoint after rotate failed: %v", err)
	}
	sig2, _ := lastSig.Load().(string)
	ts2, _ := lastTS.Load().(string)
	body2, _ := lastBody.Load().(string)
	if err := crypto.VerifyWebhookHMAC(rotated.SigningSecret, ts2, sig2, []byte(body2), "v1=", false, time.Now().UTC(), 5*time.Minute); err != nil {
		t.Fatalf("VerifyWebhookHMAC with rotated secret failed: %v", err)
	}

	// 9. Delete endpoint & verify ErrNotFound on second delete
	if err := svc.DeleteEndpoint(ctx, orgID, created.ID); err != nil {
		t.Fatalf("DeleteEndpoint failed: %v", err)
	}
	if err := svc.DeleteEndpoint(ctx, orgID, created.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound deleting already-deleted endpoint, got %v", err)
	}
}
