package webhooks

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestDeliverToEndpoint_SecretDecryptFailureIsFailClosed_P3(t *testing.T) {
	pool, vault, orgID := openWebhooksTestPG(t)
	ctx := context.Background()

	var received atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	svc := NewService(Config{
		Pool:          pool,
		Vault:         vault,
		AllowLoopback: true,
	})

	created, err := svc.CreateEndpoint(ctx, CreateEndpointInput{
		OrgID:  orgID,
		Name:   "FailClosed Hook",
		URL:    srv.URL + "/hook",
		Events: []string{"*"},
	})
	if err != nil {
		t.Fatalf("CreateEndpoint: %v", err)
	}

	// Corrupt the stored encrypted signing secret in PG so Vault decryption fails.
	if _, err := pool.Exec(ctx, `UPDATE webhook_endpoints SET signing_secret_enc = 'corrupted-ciphertext-not-valid' WHERE id = $1::uuid`, created.ID); err != nil {
		t.Fatalf("corrupt signing_secret_enc: %v", err)
	}

	del, err := svc.DeliverToEndpoint(ctx, orgID, created.ID, "test.event", "unit", created.ID, []byte(`{"ok":true}`), "")
	if err == nil {
		t.Fatalf("expected error on signing secret decrypt failure, got nil (del=%+v)", del)
	}
	if received.Load() != 0 {
		t.Fatalf("SECURITY VIOLATION: outbound unsigned HTTP request was sent (%d times) despite signing secret decryption failure!", received.Load())
	}
	if del == nil || del.Status != "failed" {
		t.Fatalf("expected failed delivery audit record to be persisted, got %+v", del)
	}
}
