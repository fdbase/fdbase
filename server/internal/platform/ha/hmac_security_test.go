package ha

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestClusterHMAC_BodyTamperingAndReplayRejected(t *testing.T) {
	secret := "cluster-hmac-secret-issue-13"
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

	// 1. Sign a POST request with JSON body.
	origBody := `{"conversation_id":"conv-1","reason":"stop"}`
	req := httptest.NewRequest(http.MethodPost, "http://10.0.0.11:8080"+InternalRunCancelPath, strings.NewReader(origBody))
	SignRequest(req, "node-b", secret, now)

	// 2. Tamper with POST body while preserving all signed headers -> MUST be rejected.
	tampered := req.Clone(req.Context())
	tampered.Body = io.NopCloser(strings.NewReader(`{"conversation_id":"conv-evil","reason":"stop"}`))
	if _, ok := VerifyRequest(tampered, secret, now.Add(5*time.Second), DefaultSignatureMaxSkew); ok {
		t.Fatalf("VerifyRequest MUST reject request with tampered POST body")
	}

	// 3. Original untampered request MUST succeed once AND leave req.Body readable for the handler.
	fromNode, ok := VerifyRequest(req, secret, now.Add(5*time.Second), DefaultSignatureMaxSkew)
	if !ok || fromNode != "node-b" {
		t.Fatalf("VerifyRequest valid POST failed: (%q, %v)", fromNode, ok)
	}
	gotBody, err := io.ReadAll(req.Body)
	if err != nil || string(gotBody) != origBody {
		t.Fatalf("VerifyRequest must restore req.Body for handler: got=%q err=%v", string(gotBody), err)
	}

	// 4. Replaying the exact same signed request inside the skew window MUST be rejected.
	replay := req.Clone(req.Context())
	replay.Body = io.NopCloser(strings.NewReader(origBody))
	if _, ok := VerifyRequest(replay, secret, now.Add(6*time.Second), DefaultSignatureMaxSkew); ok {
		t.Fatalf("VerifyRequest MUST reject replayed signed request within skew window")
	}

	// 5. Future-skew timestamp replay bypass test:
	// A request signed with ts = now + maxSkew - 5s is valid at now AND still within skew
	// at now + maxSkew + 1s (delta = 6s <= maxSkew). The replay cache MUST retain the nonce
	// through ts + maxSkew so replay at now + maxSkew + 1s is still rejected.
	futureTS := now.Add(DefaultSignatureMaxSkew - 5*time.Second)
	futureBody := `{"conversation_id":"conv-future","reason":"stop"}`
	futureReq := httptest.NewRequest(http.MethodPost, "http://10.0.0.11:8080"+InternalRunCancelPath, strings.NewReader(futureBody))
	SignRequest(futureReq, "node-b", secret, futureTS)

	if fromNode, ok := VerifyRequest(futureReq, secret, now, DefaultSignatureMaxSkew); !ok || fromNode != "node-b" {
		t.Fatalf("VerifyRequest future-skew valid request failed: (%q, %v)", fromNode, ok)
	}
	futureReplay := futureReq.Clone(futureReq.Context())
	futureReplay.Body = io.NopCloser(strings.NewReader(futureBody))
	if _, ok := VerifyRequest(futureReplay, secret, now.Add(DefaultSignatureMaxSkew+time.Second), DefaultSignatureMaxSkew); ok {
		t.Fatalf("VerifyRequest MUST reject replayed future-skew request at now + maxSkew + 1s")
	}
}
