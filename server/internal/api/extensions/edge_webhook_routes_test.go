package extensions

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/go-chi/chi/v5"

	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestEdgeWebhookGateway_HMACDedupOfflineQueueAndChallenge(t *testing.T) {
	hub := extwire.NewHub(extwire.HubOptions{})
	defer hub.Close()

	var queuedCount atomic.Int32
	h := &Handler{
		WireHub: hub,
		EdgeWebhookResolver: func(_ context.Context, pluginSlug, bindingID string) (*EdgeWebhookBinding, error) {
			return &EdgeWebhookBinding{
				OrgID:           "org-1",
				SpaceSlug:       "finance",
				SourceTable:     "invoices",
				HMACSecret:      "whsec-test-secret",
				RequireHostHMAC: true,
			}, nil
		},
		EdgeWebhookEnqueueOffline: func(_ context.Context, pluginSlug, bindingID string, req extsdk.IngestWebhookRequest) error {
			if pluginSlug == "ext-erp" && bindingID == "bind-1" && req.Secrets == nil {
				queuedCount.Add(1)
			}
			return nil
		},
	}

	r := chi.NewRouter()
	h.RegisterRaw(r, nil)

	body := []byte(`{"event":"invoice.paid","id":"inv_1"}`)
	mac := hmac.New(sha256.New, []byte("whsec-test-secret"))
	mac.Write(body)
	goodSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	// 1. Missing/invalid HMAC -> 401 Unauthorized before touching plugin/queue.
	reqBad := httptest.NewRequest(http.MethodPost, "/api/v1/webhooks/ext-erp/bind-1", bytes.NewReader(body))
	reqBad.Header.Set("X-Hub-Signature-256", "sha256="+strings.Repeat("0", 64))
	recBad := httptest.NewRecorder()
	r.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on bad HMAC, got %d: %s", recBad.Code, recBad.Body.String())
	}

	// 2. Valid HMAC when plugin offline -> 202 Accepted (queued durably).
	reqOff := httptest.NewRequest(http.MethodPost, "/api/v1/webhooks/ext-erp/bind-1", bytes.NewReader(body))
	reqOff.Header.Set("X-Hub-Signature-256", goodSig)
	reqOff.Header.Set("X-Webhook-Id", "deliv-100")
	reqOff.Header.Set("Cookie", "fdbase_session=should-be-stripped")
	recOff := httptest.NewRecorder()
	r.ServeHTTP(recOff, reqOff)
	if recOff.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted on offline plugin queue, got %d: %s", recOff.Code, recOff.Body.String())
	}
	if queuedCount.Load() != 1 {
		t.Fatalf("expected 1 durably queued offline webhook, got %d", queuedCount.Load())
	}

	// 3. Replay of identical X-Webhook-Id -> 200 OK deduplicated=true (does NOT re-queue).
	reqDup := httptest.NewRequest(http.MethodPost, "/api/v1/webhooks/ext-erp/bind-1", bytes.NewReader(body))
	reqDup.Header.Set("X-Hub-Signature-256", goodSig)
	reqDup.Header.Set("X-Webhook-Id", "deliv-100")
	recDup := httptest.NewRecorder()
	r.ServeHTTP(recDup, reqDup)
	if recDup.Code != http.StatusOK {
		t.Fatalf("expected 200 on duplicate delivery, got %d: %s", recDup.Code, recDup.Body.String())
	}
	var dupBody map[string]any
	_ = json.Unmarshal(recDup.Body.Bytes(), &dupBody)
	if dupBody["deduplicated"] != true {
		t.Fatalf("expected deduplicated=true, got %v", dupBody)
	}
	if queuedCount.Load() != 1 {
		t.Fatalf("expected duplicate delivery not to re-queue, got %d", queuedCount.Load())
	}

	// 4. Invalid plugin/binding path segment -> 400 Bad Request.
	reqInvalid := httptest.NewRequest(http.MethodPost, "/api/v1/webhooks/ext..evil/bind-1", bytes.NewReader(body))
	recInvalid := httptest.NewRecorder()
	r.ServeHTTP(recInvalid, reqInvalid)
	if recInvalid.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid plugin slug, got %d", recInvalid.Code)
	}
}
