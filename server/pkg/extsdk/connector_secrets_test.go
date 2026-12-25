package extsdk_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestConnectorSecrets_SanitizeLogValuerAndScrub(t *testing.T) {
	const (
		apiToken      = "super-secret-connector-token-998877"
		webhookSecret = "whsec_abcdef0123456789supersecret"
	)
	secrets := map[string]string{
		"api_token":      apiToken,
		"webhook_secret": webhookSecret,
	}

	syncReq := extsdk.SyncBatchRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		Secrets:     extsdk.CloneSecrets(secrets),
	}
	wbReq := extsdk.WritebackRequest{
		RequestID:   "req-1",
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		Operation:   "add_comment",
		IfMatchETag: "etag-v1",
		OriginTag:   "fdb-wb-1",
		Secrets:     extsdk.CloneSecrets(secrets),
	}
	whReq := extsdk.IngestWebhookRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		DeliveryID:  "deliv-1",
		RawBody:     []byte(`{"ok":true}`),
		Secrets:     extsdk.CloneSecrets(secrets),
	}
	discReq := extsdk.DiscoverSchemaRequest{
		ConnectorID:  "conn-1",
		SpaceSlug:    "ops",
		SourceURL:    "https://example.feishu.cn/base/app123",
		IncludeViews: true,
		Secrets:      extsdk.CloneSecrets(secrets),
	}

	// 0. DiscoverSchemaRequest JSON round-trip preserves Secrets for RPC wire transport.
	var decodedDisc extsdk.DiscoverSchemaRequest
	if err := json.Unmarshal(mustJSON(t, discReq), &decodedDisc); err != nil {
		t.Fatalf("unmarshal DiscoverSchemaRequest: %v", err)
	}
	if decodedDisc.Secrets["api_token"] != apiToken || decodedDisc.Secrets["webhook_secret"] != webhookSecret {
		t.Fatalf("DiscoverSchemaRequest.Secrets JSON round-trip failed: %+v", decodedDisc.Secrets)
	}

	// 1. Sanitized() strips secrets before any audit serialization.
	for _, raw := range [][]byte{
		mustJSON(t, syncReq.Sanitized()),
		mustJSON(t, wbReq.Sanitized()),
		mustJSON(t, whReq.Sanitized()),
		mustJSON(t, discReq.Sanitized()),
	} {
		if strings.Contains(string(raw), apiToken) || strings.Contains(string(raw), webhookSecret) {
			t.Fatalf("sanitized request leaked secret: %s", string(raw))
		}
	}

	// 2. slog.LogValuer MUST NEVER emit plaintext secrets.
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("connector rpc", "sync", syncReq, "wb", wbReq, "wh", whReq, "discover", discReq)
	logged := logBuf.String()
	if strings.Contains(logged, apiToken) || strings.Contains(logged, webhookSecret) {
		t.Fatalf("slog output leaked secret: %s", logged)
	}
	if !strings.Contains(logged, "[REDACTED:2 keys]") {
		t.Fatalf("expected redacted summary in slog output, got: %s", logged)
	}

	// 3. ScrubSecrets & ScrubSecretMap scrub known values, URL params, and bearer/prefixed keys.
	dirty := "POST https://api.example.com/hook?token=secretquery123 failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef with " + apiToken + " and ghp_1234567890abcdef"
	clean := extsdk.ScrubSecrets(dirty, secrets)
	for _, leaked := range []string{"secretquery123", "eyJhbGciOiJIUzI1NiJ9.abcdef", apiToken, "ghp_1234567890abcdef"} {
		if strings.Contains(clean, leaked) {
			t.Fatalf("ScrubSecrets failed to redact %q from %q", leaked, clean)
		}
	}

	scrubbedMap := extsdk.ScrubSecretMap(map[string]any{
		"body": "token=" + apiToken,
		"nested": map[string]any{
			"header": "Bearer supersecretbearer123456",
			"tags":   []string{"safe", webhookSecret},
		},
	}, secrets)
	mapJSON := string(mustJSON(t, scrubbedMap))
	if strings.Contains(mapJSON, apiToken) || strings.Contains(mapJSON, webhookSecret) || strings.Contains(mapJSON, "supersecretbearer123456") {
		t.Fatalf("ScrubSecretMap leaked secret: %s", mapJSON)
	}

	// 4. ClearSecrets zeroes and removes all keys.
	extsdk.ClearSecrets(syncReq.Secrets)
	if len(syncReq.Secrets) != 0 {
		t.Fatalf("expected ClearSecrets to empty map, got len=%d", len(syncReq.Secrets))
	}

	// 5. IngestWebhookRequest validation + RecordLineage.SourceETag round-trip.
	if err := whReq.Validate(); err != nil {
		t.Fatalf("valid IngestWebhookRequest rejected: %v", err)
	}
	oversized := whReq
	oversized.RawBody = bytes.Repeat([]byte("a"), extsdk.MaxConnectorWebhookBodyBytes+1)
	if err := oversized.Validate(); err == nil {
		t.Fatalf("expected oversized IngestWebhookRequest (>1 MiB) to fail validation")
	}

	lin := extsdk.RecordLineage{
		SourceSystem: "external:demo",
		SourcePK:     "ITEM-1",
		SyncedAt:     time.Now().UTC(),
		SourceETag:   "W/\"etag-42\"",
	}
	var decoded extsdk.RecordLineage
	if err := json.Unmarshal(mustJSON(t, lin), &decoded); err != nil || decoded.SourceETag != lin.SourceETag {
		t.Fatalf("SourceETag round-trip failed: %+v err=%v", decoded, err)
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return b
}
