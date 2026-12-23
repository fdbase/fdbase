package ha

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestControlBusPayloadLimitAndHighFreqGuard(t *testing.T) {
	// 1. Valid compact control signal passes <= 7500B check.
	raw, err := ValidateAndEncode(ControlSignal{
		Type:   EventAuthRevoked,
		Origin: "node-a",
		UserID: "user-123",
		Reason: "disabled",
	})
	if err != nil {
		t.Fatalf("expected valid signal to pass, got %v", err)
	}
	if len(raw) == 0 || len(raw) > MaxPayloadBytes {
		t.Fatalf("unexpected encoded size: %d", len(raw))
	}

	// 2. Oversized payload (> 7500 bytes) MUST be rejected with ErrPayloadTooLarge.
	oversizedData, _ := json.Marshal(map[string]string{
		"blob": strings.Repeat("x", MaxPayloadBytes+128),
	})
	_, err = ValidateAndEncode(ControlSignal{
		Type:   EventBrandReloaded,
		Origin: "node-a",
		Data:   oversizedData,
	})
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("expected ErrPayloadTooLarge for oversized payload, got %v", err)
	}

	// 3. Exact boundary test: construct payload right at 7500 bytes vs 7501 bytes.
	baseSig := ControlSignal{
		ID:     "fixed-id-0001",
		Type:   EventApprovalDecided,
		Origin: "node-a",
		SentAt: time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC),
		Data:   json.RawMessage(`""`),
	}
	baseRaw, err := ValidateAndEncode(baseSig)
	if err != nil {
		t.Fatalf("encode base signal: %v", err)
	}
	remaining := MaxPayloadBytes - len(baseRaw)
	exactSig := baseSig
	exactSig.Data = json.RawMessage(`"` + strings.Repeat("a", remaining) + `"`)
	exactRaw, err := ValidateAndEncode(exactSig)
	if err != nil {
		t.Fatalf("expected exact 7500B payload to pass, got %v", err)
	}
	if len(exactRaw) != MaxPayloadBytes {
		t.Fatalf("expected exact %d bytes, got %d", MaxPayloadBytes, len(exactRaw))
	}
	overOneSig := baseSig
	overOneSig.Data = json.RawMessage(`"` + strings.Repeat("a", remaining+1) + `"`)
	if _, err := ValidateAndEncode(overOneSig); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("expected 7501B payload to fail with ErrPayloadTooLarge, got %v", err)
	}

	// 4. High-frequency SSE token stream events MUST be blocked.
	for _, forbidden := range []string{
		"llm.token",
		"llm.token.chunk",
		"sse.token",
		"stream.delta",
		"message.delta",
		"token.delta",
		"text_delta",
		"thinking_delta",
	} {
		_, err := ValidateAndEncode(ControlSignal{
			Type:   forbidden,
			Origin: "node-a",
		})
		if !errors.Is(err, ErrHighFreqStreamBlocked) {
			t.Fatalf("expected ErrHighFreqStreamBlocked for %q, got %v", forbidden, err)
		}
	}
}

func TestControlBusHMACSignatureAndPeers(t *testing.T) {
	peers := ParsePeers("node-a=http://10.0.0.11:8080/, node-b=http://10.0.0.12:8080, invalid-entry, =http://bad")
	if len(peers) != 2 || peers["node-a"] != "http://10.0.0.11:8080" || peers["node-b"] != "http://10.0.0.12:8080" {
		t.Fatalf("unexpected parsed peers: %#v", peers)
	}

	reg := NewPeerRegistry("node-a", "http://10.0.0.11:8080", peers)
	if u, ok := reg.ResolvePeerURL("node-b"); !ok || u != "http://10.0.0.12:8080" {
		t.Fatalf("ResolvePeerURL(node-b) = (%q, %v)", u, ok)
	}
	snap := reg.Snapshot()
	if len(snap) != 2 || !snap[0].Self || snap[0].NodeID != "node-a" || snap[1].NodeID != "node-b" {
		t.Fatalf("unexpected peer snapshot: %#v", snap)
	}

	secret := "super-cluster-secret-key"
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	req := httptest.NewRequest(http.MethodPost, "http://10.0.0.11:8080/api/v1/internal/cluster/runs/cancel?run_id=r1", nil)
	SignRequest(req, "node-b", secret, now)

	if req.Header.Get(HeaderClusterSig) == "" {
		t.Fatalf("expected %s header to be populated", HeaderClusterSig)
	}
	fromNode, ok := VerifyRequest(req, secret, now.Add(30*time.Second), DefaultSignatureMaxSkew)
	if !ok || fromNode != "node-b" {
		t.Fatalf("VerifyRequest valid failed: (%q, %v)", fromNode, ok)
	}

	// Reject wrong secret.
	if _, ok := VerifyRequest(req, "wrong-secret", now, DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected VerifyRequest to reject wrong secret")
	}

	// Reject stale timestamp outside skew window.
	if _, ok := VerifyRequest(req, secret, now.Add(10*time.Minute), DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected VerifyRequest to reject expired timestamp")
	}

	// Reject tampered query/path.
	tampered := req.Clone(context.Background())
	tampered.URL.RawQuery = "run_id=r2"
	if _, ok := VerifyRequest(tampered, secret, now, DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected VerifyRequest to reject tampered query")
	}
}

func TestControlBusSSEProxyAndLoopGuard(t *testing.T) {
	// Upstream mock node-a streaming SSE.
	var sawSig string
	var sawProxiedFrom string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawSig = r.Header.Get(HeaderClusterSig)
		sawProxiedFrom = r.Header.Get(HeaderProxiedFrom)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "event: text_delta\ndata: {\"delta\":\"hello\"}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}))
	defer upstream.Close()

	proxy, err := NewSSEPeerProxy(upstream.URL, "node-b", "node-a", "cluster-sec", nil, nil)
	if err != nil {
		t.Fatalf("NewSSEPeerProxy: %v", err)
	}
	if proxy.FlushInterval != -1 {
		t.Fatalf("expected FlushInterval == -1, got %v", proxy.FlushInterval)
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://node-b/api/v1/conversations/c1/events", nil)
	if DetectProxyLoop(req, "node-b") {
		t.Fatalf("fresh client request must not trigger loop detection")
	}
	proxy.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if rec.Header().Get(HeaderProxiedFrom) != "node-b" {
		t.Fatalf("expected %s=node-b, got %q", HeaderProxiedFrom, rec.Header().Get(HeaderProxiedFrom))
	}
	if rec.Header().Get(HeaderProxiedTarget) != "node-a" {
		t.Fatalf("expected %s=node-a, got %q", HeaderProxiedTarget, rec.Header().Get(HeaderProxiedTarget))
	}
	if !strings.Contains(rec.Body.String(), "hello") {
		t.Fatalf("expected proxied SSE body, got %q", rec.Body.String())
	}
	if sawSig == "" || sawProxiedFrom != "node-b" {
		t.Fatalf("upstream did not receive expected proxy/HMAC headers: sig=%q from=%q", sawSig, sawProxiedFrom)
	}

	// Loop guard test: request already carrying X-FDBase-Proxied-From must be flagged.
	loopReq := httptest.NewRequest(http.MethodGet, "http://node-a/api/v1/conversations/c1/events", nil)
	loopReq.Header.Set(HeaderProxiedFrom, "node-b")
	if !DetectProxyLoop(loopReq, "node-a") {
		t.Fatalf("expected DetectProxyLoop to detect already-proxied request")
	}
}

func TestControlBusPG17ListenNotify(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 ControlBus LISTEN/NOTIFY test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_habus_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, err := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); err != nil {
			t.Errorf("drop isolated db %s: %v", tempDB, err)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	poolA, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("poolA: %v", err)
	}
	t.Cleanup(poolA.Close)

	poolB, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("poolB: %v", err)
	}
	t.Cleanup(poolB.Close)

	busA, err := NewControlBus(BusConfig{DirectPool: poolA, NodeID: "node-a", Channel: DefaultChannel})
	if err != nil {
		t.Fatalf("busA: %v", err)
	}
	t.Cleanup(func() { _ = busA.Close() })

	busB, err := NewControlBus(BusConfig{DirectPool: poolB, NodeID: "node-b", Channel: DefaultChannel})
	if err != nil {
		t.Fatalf("busB: %v", err)
	}
	t.Cleanup(func() { _ = busB.Close() })

	selfReceived := make(chan ControlSignal, 4)
	busA.Subscribe("*", func(_ context.Context, sig ControlSignal) {
		selfReceived <- sig
	})

	remoteReceived := make(chan ControlSignal, 4)
	busB.Subscribe(EventAuthRevoked, func(_ context.Context, sig ControlSignal) {
		remoteReceived <- sig
	})

	if err := busA.Start(ctx); err != nil {
		t.Fatalf("busA.Start: %v", err)
	}
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("busB.Start: %v", err)
	}
	if err := busA.WaitReady(ctx); err != nil {
		t.Fatalf("busA.WaitReady: %v", err)
	}
	if err := busB.WaitReady(ctx); err != nil {
		t.Fatalf("busB.WaitReady: %v", err)
	}

	if err := busA.Publish(ctx, ControlSignal{
		Type:   EventAuthRevoked,
		UserID: "user-42",
		Reason: "disabled",
	}); err != nil {
		t.Fatalf("busA.Publish: %v", err)
	}

	select {
	case got := <-remoteReceived:
		if got.Origin != "node-a" || got.UserID != "user-42" || got.Type != EventAuthRevoked {
			t.Fatalf("unexpected remote signal: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for PG17 LISTEN/NOTIFY auth_revoked on node-b")
	}

	// Ensure self-originated signal was suppressed on busA.
	select {
	case unexpected := <-selfReceived:
		t.Fatalf("busA should suppress self-originated loopback signal, got %+v", unexpected)
	case <-time.After(150 * time.Millisecond):
	}

	// Ensure closing ControlBus cleans up LISTEN subscriptions on pooled connections.
	singleCfg, err := pgxpool.ParseConfig(testDSN)
	if err != nil {
		t.Fatalf("parse singleCfg: %v", err)
	}
	singleCfg.MaxConns = 1
	singlePool, err := pgxpool.NewWithConfig(ctx, singleCfg)
	if err != nil {
		t.Fatalf("singlePool: %v", err)
	}
	t.Cleanup(singlePool.Close)

	busC, err := NewControlBus(BusConfig{DirectPool: singlePool, NodeID: "node-c", Channel: "fdbase_ctrl_cleanup"})
	if err != nil {
		t.Fatalf("busC: %v", err)
	}
	if err := busC.Start(ctx); err != nil {
		t.Fatalf("busC.Start: %v", err)
	}
	if err := busC.WaitReady(ctx); err != nil {
		t.Fatalf("busC.WaitReady: %v", err)
	}
	if err := busC.Close(); err != nil {
		t.Fatalf("busC.Close: %v", err)
	}

	var listeningCount int
	if err := singlePool.QueryRow(ctx, `SELECT count(*) FROM pg_listening_channels()`).Scan(&listeningCount); err != nil {
		t.Fatalf("query pg_listening_channels: %v", err)
	}
	if listeningCount != 0 {
		t.Fatalf("expected 0 lingering LISTEN channels after ControlBus.Close, got %d", listeningCount)
	}
}
