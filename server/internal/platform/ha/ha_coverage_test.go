package ha

import (
	"bytes"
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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type errReadCloser struct{}

func (errReadCloser) Read([]byte) (int, error) { return 0, errors.New("boom read error") }
func (errReadCloser) Close() error             { return nil }

func TestPeerRegistryLifecycleAndNilSafety(t *testing.T) {
	// Nil receiver guards must never panic and must return zero/empty values.
	var nilReg *PeerRegistry
	if nilReg.SelfID() != "" || nilReg.SelfURL() != "" {
		t.Fatalf("nil PeerRegistry must return empty self metadata")
	}
	nilReg.SetSelfMeta("1.0.0", "systemd")
	nilReg.UpsertPeer("node-x", "http://10.0.0.1:8080")
	nilReg.UpsertPeerMeta("node-x", "http://10.0.0.1:8080", "1.0.0", "docker")
	nilReg.RemovePeer("node-x")
	if u, ok := nilReg.ResolvePeerURL("node-x"); ok || u != "" {
		t.Fatalf("nil PeerRegistry.ResolvePeerURL = (%q, %v)", u, ok)
	}
	if snap := nilReg.Snapshot(); len(snap) != 0 {
		t.Fatalf("nil PeerRegistry.Snapshot = %#v", snap)
	}

	// Default selfID + staticPeers supplying selfURL + skipping invalid entries.
	reg := NewPeerRegistry("", "", map[string]string{
		"fdbase-node-local": "http://10.0.0.10:8080///",
		"node-c":            "https://10.0.0.13:8443/",
		"node-b":            "http://10.0.0.12:8080",
		"bad-scheme":        "ftp://10.0.0.99:21",
		"missing-host":      "http://",
		"":                  "http://10.0.0.14:8080",
	})
	if reg.SelfID() != "fdbase-node-local" {
		t.Fatalf("expected default selfID, got %q", reg.SelfID())
	}
	if reg.SelfURL() != "http://10.0.0.10:8080" {
		t.Fatalf("expected selfURL hydrated from staticPeers, got %q", reg.SelfURL())
	}

	// SetSelfMeta updates version and deploy mode.
	reg.SetSelfMeta("2.4.0", "helm")
	// UpsertPeerMeta updates existing peer and preserves version/deployMode when blank.
	reg.UpsertPeerMeta("node-b", "http://10.0.0.22:8080", "2.4.0", "helm")
	reg.UpsertPeer("node-b", "http://10.0.0.23:8080")
	// UpsertPeerMeta with empty nodeID is a no-op.
	reg.UpsertPeerMeta("   ", "http://10.0.0.99:8080", "9.9.9", "oem")
	// UpsertPeerMeta updating self updates selfURL as well.
	reg.UpsertPeerMeta("fdbase-node-local", "http://10.0.0.11:8080/", "", "")
	if reg.SelfURL() != "http://10.0.0.11:8080" {
		t.Fatalf("expected updated selfURL, got %q", reg.SelfURL())
	}

	// Peer with empty URL is not resolvable.
	reg.UpsertPeer("node-nourl", "not-a-url")
	if u, ok := reg.ResolvePeerURL("node-nourl"); ok || u != "" {
		t.Fatalf("expected unresolvable peer with invalid URL, got (%q, %v)", u, ok)
	}
	if u, ok := reg.ResolvePeerURL("   "); ok || u != "" {
		t.Fatalf("expected empty nodeID not resolvable, got (%q, %v)", u, ok)
	}

	// RemovePeer must refuse to delete self, but delete remote peers.
	reg.RemovePeer("fdbase-node-local")
	reg.RemovePeer("node-nourl")
	reg.RemovePeer("node-c")

	snap := reg.Snapshot()
	if len(snap) != 2 {
		t.Fatalf("expected 2 peers (self + node-b), got %#v", snap)
	}
	if !snap[0].Self || snap[0].NodeID != "fdbase-node-local" || snap[0].Version != "2.4.0" || snap[0].DeployMode != "helm" {
		t.Fatalf("unexpected self snapshot: %+v", snap[0])
	}
	if snap[1].Self || snap[1].NodeID != "node-b" || snap[1].PeerURL != "http://10.0.0.23:8080" || snap[1].Version != "2.4.0" {
		t.Fatalf("unexpected node-b snapshot (version should be preserved): %+v", snap[1])
	}

	// Concurrent Upsert/Resolve/Snapshot race check.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("peer-%d", idx)
			reg.UpsertPeerMeta(id, fmt.Sprintf("http://10.0.1.%d:8080", idx), "2.4.0", "systemd")
			_, _ = reg.ResolvePeerURL(id)
			_ = reg.Snapshot()
			reg.RemovePeer(id)
		}(i)
	}
	wg.Wait()
}

func TestReplayCacheEvictionAndCapAndHMACEdgeCases(t *testing.T) {
	// Direct replay cache behavior: nil map init, expiry re-accept, 1024-entry prune, max cap.
	cache := &clusterReplayCache{}
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	if !cache.checkAndRecord("k1", base, 10*time.Second) {
		t.Fatalf("first record must succeed")
	}
	if cache.checkAndRecord("k1", base.Add(5*time.Second), 10*time.Second) {
		t.Fatalf("replay within TTL must fail")
	}
	if !cache.checkAndRecord("k1", base.Add(11*time.Second), 10*time.Second) {
		t.Fatalf("re-use after expiry must succeed")
	}
	// Populate > 1024 expired entries and verify prune runs and frees space.
	for i := 0; i < 1030; i++ {
		cache.entries[fmt.Sprintf("old-%d", i)] = base.Add(-time.Second)
	}
	if !cache.checkAndRecord("fresh-after-prune", base, time.Minute) {
		t.Fatalf("record after pruning expired entries must succeed")
	}
	if len(cache.entries) > 5 {
		t.Fatalf("expected expired entries to be pruned, remaining=%d", len(cache.entries))
	}

	// Enforce hard cap at maxReplayEntries when all entries are unexpired.
	capCache := &clusterReplayCache{entries: make(map[string]time.Time, maxReplayEntries)}
	for i := 0; i < maxReplayEntries; i++ {
		capCache.entries[fmt.Sprintf("live-%d", i)] = base.Add(time.Hour)
	}
	if capCache.checkAndRecord("overflow", base, time.Minute) {
		t.Fatalf("expected hard cap rejection when cache reaches maxReplayEntries")
	}

	// SignRequest / VerifyRequest edge cases.
	SignRequest(nil, "node-a", "sec", base)
	reqNoSec := httptest.NewRequest(http.MethodGet, "http://10.0.0.1:8080/ping", nil)
	SignRequest(reqNoSec, "node-a", "   ", base)
	if reqNoSec.Header.Get(HeaderClusterNode) != "node-a" || reqNoSec.Header.Get(HeaderClusterSig) != "" {
		t.Fatalf("empty secret must only set node header without signature")
	}

	reqErrBody := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080/ping", errReadCloser{})
	SignRequest(reqErrBody, "node-a", "sec", time.Time{})
	if reqErrBody.Header.Get(HeaderClusterSig) != "" {
		t.Fatalf("unreadable body must abort signing")
	}

	if _, ok := VerifyRequest(nil, "sec", base, 0); ok {
		t.Fatalf("nil request must fail verification")
	}
	if _, ok := VerifyRequest(reqNoSec, "", base, 0); ok {
		t.Fatalf("empty secret must fail verification")
	}
	if _, ok := VerifyRequest(reqNoSec, "sec", base, 0); ok {
		t.Fatalf("missing signature headers must fail verification")
	}

	// Invalid timestamp header.
	badTSReq := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080/x", strings.NewReader("hi"))
	SignRequest(badTSReq, "node-a", "sec", time.Time{})
	badTSReq.Header.Set(HeaderClusterTimestamp, "not-an-int")
	if _, ok := VerifyRequest(badTSReq, "sec", time.Time{}, 0); ok {
		t.Fatalf("non-integer timestamp must fail verification")
	}

	// VerifyRequest with unreadable body after valid timestamp/headers.
	signedErrBody := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080/x", strings.NewReader("hi"))
	SignRequest(signedErrBody, "node-a", "sec", base)
	signedErrBody.Body = errReadCloser{}
	if _, ok := VerifyRequest(signedErrBody, "sec", base, 0); ok {
		t.Fatalf("unreadable body during VerifyRequest must fail")
	}

	// VerifyRequest with future timestamp beyond skew (negative delta branch).
	futureBad := httptest.NewRequest(http.MethodGet, "http://10.0.0.1:8080/x", nil)
	SignRequest(futureBad, "node-a", "sec", base.Add(10*time.Minute))
	if _, ok := VerifyRequest(futureBad, "sec", base, DefaultSignatureMaxSkew); ok {
		t.Fatalf("future timestamp beyond maxSkew must fail")
	}

	// Verify GetBody restored by readAndRestoreBody works repeatedly.
	reqBody := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080/x", strings.NewReader("payload-123"))
	SignRequest(reqBody, "node-a", "sec", base)
	rc, err := reqBody.GetBody()
	if err != nil {
		t.Fatalf("GetBody: %v", err)
	}
	b, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(b) != "payload-123" {
		t.Fatalf("unexpected GetBody content: %q", string(b))
	}
}

func TestProxyEndpointsAndErrorPaths(t *testing.T) {
	// DetectProxyLoop edge cases.
	if DetectProxyLoop(nil, "node-a") {
		t.Fatalf("nil request must not trigger loop detection")
	}
	blankLoopReq := httptest.NewRequest(http.MethodGet, "http://node-a/sse", nil)
	blankLoopReq.Header.Add(HeaderProxiedFrom, " ,  ")
	if DetectProxyLoop(blankLoopReq, "node-a") {
		t.Fatalf("blank X-FDBase-Proxied-From header must not trigger loop detection")
	}

	// NewSSEPeerProxy invalid URL error.
	if _, err := NewSSEPeerProxy("ftp://bad-peer", "node-a", "node-b", "sec", nil, nil); err == nil {
		t.Fatalf("expected invalid peer URL error")
	}

	// NewSSEPeerProxy header preservation (Authorization, Cookie, Last-Event-ID, chained ProxiedFrom).
	var gotAuth, gotCookie, gotLastID, gotAccept, gotAcceptEnc, gotProxiedFrom string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotCookie = r.Header.Get("Cookie")
		gotLastID = r.Header.Get("Last-Event-ID")
		gotAccept = r.Header.Get("Accept")
		gotAcceptEnc = r.Header.Get("Accept-Encoding")
		gotProxiedFrom = r.Header.Get(HeaderProxiedFrom)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok")
	}))
	defer upstream.Close()

	proxy, err := NewSSEPeerProxy(upstream.URL, "node-b", "node-a", "sec", nil, nil)
	if err != nil {
		t.Fatalf("NewSSEPeerProxy: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "http://node-b/events", nil)
	req.Header.Set("Authorization", "Bearer tok-1")
	req.Header.Set("Cookie", "sid=abc")
	req.Header.Set("Last-Event-ID", "42")
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set(HeaderProxiedFrom, "node-edge")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if gotAuth != "Bearer tok-1" || gotCookie != "sid=abc" || gotLastID != "42" || gotAccept != "text/event-stream" || gotAcceptEnc != "identity" || gotProxiedFrom != "node-edge, node-b" {
		t.Fatalf("unexpected forwarded headers: auth=%q cookie=%q lastID=%q accept=%q enc=%q from=%q",
			gotAuth, gotCookie, gotLastID, gotAccept, gotAcceptEnc, gotProxiedFrom)
	}
	if rec.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatalf("expected X-Accel-Buffering=no, got %q", rec.Header().Get("X-Accel-Buffering"))
	}

	// ErrorHandler: custom onError callback vs default 502 response.
	failingTransport := roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("upstream dial refused")
	})
	var onErrCalled bool
	proxyCustomErr, err := NewSSEPeerProxy("http://127.0.0.1:1", "node-b", "node-a", "sec", failingTransport, func(w http.ResponseWriter, r *http.Request, err error) {
		onErrCalled = true
		w.Header().Set(HeaderProxyFallback, "db-tail")
		w.WriteHeader(http.StatusAccepted)
	})
	if err != nil {
		t.Fatalf("NewSSEPeerProxy custom err: %v", err)
	}
	recErr := httptest.NewRecorder()
	proxyCustomErr.ServeHTTP(recErr, httptest.NewRequest(http.MethodGet, "http://node-b/events", nil))
	if !onErrCalled || recErr.Code != http.StatusAccepted || recErr.Header().Get(HeaderProxyFallback) != "db-tail" {
		t.Fatalf("expected custom onError fallback, called=%v code=%d", onErrCalled, recErr.Code)
	}

	proxyDefaultErr, err := NewSSEPeerProxy("http://127.0.0.1:1", "node-b", "node-a", "sec", failingTransport, nil)
	if err != nil {
		t.Fatalf("NewSSEPeerProxy default err: %v", err)
	}
	rec502 := httptest.NewRecorder()
	proxyDefaultErr.ServeHTTP(rec502, httptest.NewRequest(http.MethodGet, "http://node-b/events", nil))
	if rec502.Code != http.StatusBadGateway {
		t.Fatalf("expected default 502 Bad Gateway, got %d", rec502.Code)
	}

	// SendInternalCancel, SendInternalNodeCancel, DoSignedPeerJSON against an HMAC-verifying server.
	secret := "peer-hmac-secret-test"
	var failStatus atomic.Int32
	peerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nodeID, ok := VerifyRequest(r, secret, time.Now().UTC(), DefaultSignatureMaxSkew)
		if !ok {
			http.Error(w, "invalid hmac", http.StatusUnauthorized)
			return
		}
		if st := failStatus.Load(); st != 0 {
			w.WriteHeader(int(st))
			return
		}
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("X-Verified-Node", nodeID)
		w.Header().Set("X-Got-Path", r.URL.Path)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
	}))
	defer peerSrv.Close()

	ctx := context.Background()
	if err := SendInternalCancel(ctx, "not-a-url", InternalCancelRequest{ConversationID: "c1"}, "node-b", secret, nil); err == nil {
		t.Fatalf("expected invalid URL error for SendInternalCancel")
	}
	if err := SendInternalCancel(ctx, peerSrv.URL, InternalCancelRequest{ConversationID: "c1", RunID: "r1", Reason: "user_stop"}, "node-b", secret, nil); err != nil {
		t.Fatalf("SendInternalCancel valid: %v", err)
	}
	failStatus.Store(http.StatusInternalServerError)
	if err := SendInternalCancel(ctx, peerSrv.URL, InternalCancelRequest{ConversationID: "c1"}, "node-b", secret, peerSrv.Client()); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("expected HTTP 500 error from SendInternalCancel, got %v", err)
	}

	failStatus.Store(0)
	if err := SendInternalNodeCancel(ctx, "", InternalNodeCancelRequest{NodeSlug: "gpu-1", RunID: "r1"}, "node-b", secret, nil); err == nil {
		t.Fatalf("expected invalid URL error for SendInternalNodeCancel")
	}
	if err := SendInternalNodeCancel(ctx, peerSrv.URL, InternalNodeCancelRequest{NodeSlug: "gpu-1", RunID: "r1", Reason: "timeout"}, "node-b", secret, nil); err != nil {
		t.Fatalf("SendInternalNodeCancel valid: %v", err)
	}
	failStatus.Store(http.StatusForbidden)
	if err := SendInternalNodeCancel(ctx, peerSrv.URL, InternalNodeCancelRequest{NodeSlug: "gpu-1", RunID: "r1"}, "node-b", secret, peerSrv.Client()); err == nil || !strings.Contains(err.Error(), "HTTP 403") {
		t.Fatalf("expected HTTP 403 error from SendInternalNodeCancel, got %v", err)
	}

	failStatus.Store(0)
	if _, err := DoSignedPeerJSON(ctx, "invalid", "/x", map[string]string{"a": "b"}, "node-b", secret, nil); err == nil {
		t.Fatalf("expected invalid URL error for DoSignedPeerJSON")
	}
	if _, err := DoSignedPeerJSON(ctx, peerSrv.URL, "/x", make(chan int), "node-b", secret, nil); err == nil {
		t.Fatalf("expected JSON marshal error for DoSignedPeerJSON")
	}
	resp, err := DoSignedPeerJSON(ctx, peerSrv.URL, "api/v1/internal/cluster/compute-nodes/local-llm", map[string]string{"model": "qwen"}, "node-b", secret, nil)
	if err != nil {
		t.Fatalf("DoSignedPeerJSON valid: %v", err)
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Verified-Node") != "node-b" || resp.Header.Get("X-Got-Path") != InternalNodeLocalLLMPath || !bytes.Contains(bodyBytes, []byte("qwen")) {
		t.Fatalf("unexpected DoSignedPeerJSON response: status=%d node=%q path=%q body=%q",
			resp.StatusCode, resp.Header.Get("X-Verified-Node"), resp.Header.Get("X-Got-Path"), string(bodyBytes))
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestControlBusValidationNilGuardsAndPG17Reconnect(t *testing.T) {
	// Nil receiver guards.
	var nilBus *ControlBus
	if nilBus.NodeID() != "" || nilBus.Channel() != "" || nilBus.Peers() != nil || nilBus.ClusterSecret() != "" || nilBus.Connected() {
		t.Fatalf("nil ControlBus accessors must return zero values")
	}
	if u, ok := nilBus.ResolvePeerURL("node-a"); ok || u != "" {
		t.Fatalf("nil ControlBus.ResolvePeerURL = (%q, %v)", u, ok)
	}
	if err := nilBus.Publish(context.Background(), ControlSignal{Type: EventAuthRevoked}); err != nil {
		t.Fatalf("nil ControlBus.Publish must be no-op, got %v", err)
	}
	nilBus.Subscribe("*", func(context.Context, ControlSignal) {})()
	if err := nilBus.Start(context.Background()); err != nil {
		t.Fatalf("nil ControlBus.Start must be no-op, got %v", err)
	}
	if err := nilBus.WaitReady(context.Background()); err != nil {
		t.Fatalf("nil ControlBus.WaitReady must be no-op, got %v", err)
	}
	if err := nilBus.Close(); err != nil {
		t.Fatalf("nil ControlBus.Close must be no-op, got %v", err)
	}

	// Constructor validation errors.
	if _, err := NewControlBus(BusConfig{}); !errors.Is(err, ErrNilPool) {
		t.Fatalf("expected ErrNilPool, got %v", err)
	}
	for _, badCh := range []string{"1starts_with_digit", "has-dash", strings.Repeat("a", 64), "drop;table"} {
		if _, err := validateChannel(badCh); !errors.Is(err, ErrInvalidChannel) {
			t.Fatalf("expected ErrInvalidChannel for %q, got %v", badCh, err)
		}
	}
	if ch, err := validateChannel("  "); err != nil || ch != DefaultChannel {
		t.Fatalf("empty channel should default to %q, got (%q, %v)", DefaultChannel, ch, err)
	}

	// ValidateAndEncode edge cases.
	if _, err := ValidateAndEncode(ControlSignal{Type: "  "}); !errors.Is(err, ErrInvalidSignal) {
		t.Fatalf("expected ErrInvalidSignal for empty type, got %v", err)
	}
	if _, err := ValidateAndEncode(ControlSignal{Type: EventKillSwitch, Data: json.RawMessage(`{invalid`)}); !errors.Is(err, ErrInvalidSignal) {
		t.Fatalf("expected ErrInvalidSignal for invalid JSON data, got %v", err)
	}

	// Live PG17 tests: accessors, idempotent Start/Close, unsubscribe, panic recovery, malformed NOTIFY, and LISTEN reconnect.
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 ControlBus reconnect/lifecycle test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_hacov_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create db %s: %v", tempDB, err)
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
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)

	if _, err := NewControlBus(BusConfig{DirectPool: pool, Channel: "bad-channel!"}); !errors.Is(err, ErrInvalidChannel) {
		t.Fatalf("expected ErrInvalidChannel from NewControlBus, got %v", err)
	}

	peers := NewPeerRegistry("node-alpha", "http://10.0.0.1:8080", map[string]string{"node-beta": "http://10.0.0.2:8080"})
	bus, err := NewControlBus(BusConfig{
		DirectPool:    pool,
		NodeID:        "", // verify default fallback
		Channel:       "fdbase_ctrl_cov",
		Peers:         peers,
		ClusterSecret: "  secret-xyz  ",
	})
	if err != nil {
		t.Fatalf("NewControlBus: %v", err)
	}
	t.Cleanup(func() { _ = bus.Close() })

	if bus.NodeID() != "fdbase-node-local" || bus.Channel() != "fdbase_ctrl_cov" || bus.Peers() != peers || bus.ClusterSecret() != "secret-xyz" {
		t.Fatalf("unexpected bus accessors: node=%q ch=%q sec=%q", bus.NodeID(), bus.Channel(), bus.ClusterSecret())
	}
	if peerURL, ok := bus.ResolvePeerURL("node-beta"); !ok || peerURL != "http://10.0.0.2:8080" {
		t.Fatalf("ResolvePeerURL(node-beta) = (%q, %v)", peerURL, ok)
	}

	// WaitReady with canceled context before Start must return context error.
	canceledCtx, cancelNow := context.WithCancel(ctx)
	cancelNow()
	if err := bus.WaitReady(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from WaitReady before Start, got %v", err)
	}

	// Publish high-freq signal must fail before hitting PG.
	if err := bus.Publish(ctx, ControlSignal{Type: "llm.token"}); !errors.Is(err, ErrHighFreqStreamBlocked) {
		t.Fatalf("expected ErrHighFreqStreamBlocked from Publish, got %v", err)
	}

	// Subscribe validation + unsubscribe + panic recovery.
	bus.Subscribe("", func(context.Context, ControlSignal) {})()
	bus.Subscribe(EventKillSwitch, nil)()

	var unsubHits atomic.Int32
	unsub := bus.Subscribe(EventKillSwitch, func(context.Context, ControlSignal) {
		unsubHits.Add(1)
	})
	unsub()
	unsub() // idempotent

	gotAfterPanic := make(chan ControlSignal, 4)
	bus.Subscribe(EventKillSwitch, func(context.Context, ControlSignal) {
		panic("simulated subscriber crash")
	})
	bus.Subscribe("*", func(_ context.Context, sig ControlSignal) {
		gotAfterPanic <- sig
	})

	if err := bus.Start(ctx); err != nil {
		t.Fatalf("bus.Start: %v", err)
	}
	// Second Start is an idempotent no-op.
	if err := bus.Start(ctx); err != nil {
		t.Fatalf("second bus.Start: %v", err)
	}
	if err := bus.WaitReady(ctx); err != nil {
		t.Fatalf("bus.WaitReady: %v", err)
	}
	if !bus.Connected() {
		t.Fatalf("expected bus.Connected() == true after WaitReady")
	}

	// Direct handleNotification edge cases: nil, blank, malformed JSON.
	bus.handleNotification(ctx, nil)
	bus.handleNotification(ctx, &pgconn.Notification{Payload: "   "})
	bus.handleNotification(ctx, &pgconn.Notification{Payload: "{not-json"})

	// Publish from another origin and confirm panic-isolated delivery & unsubscribed handler skipped.
	if err := bus.Publish(ctx, ControlSignal{
		Type:   EventKillSwitch,
		Origin: "node-remote",
		Reason: "emergency",
	}); err != nil {
		t.Fatalf("Publish remote signal: %v", err)
	}
	select {
	case got := <-gotAfterPanic:
		if got.Type != EventKillSwitch || got.Reason != "emergency" {
			t.Fatalf("unexpected signal: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for signal after panicking subscriber")
	}
	if unsubHits.Load() != 0 {
		t.Fatalf("unsubscribed handler should not have been invoked")
	}

	// Force-terminate the backend LISTEN session in PG17 to verify automatic reconnect in runListenLoop!
	if _, err := adminPool.Exec(ctx, `
		SELECT pg_terminate_backend(pid)
		FROM pg_stat_activity
		WHERE datname = $1 AND query ILIKE 'LISTEN fdbase_ctrl_cov%'
	`, tempDB); err != nil {
		t.Fatalf("terminate LISTEN backend: %v", err)
	}

	// Poll until bus reconnects and delivers a post-reconnect signal.
	deadline := time.Now().Add(5 * time.Second)
	reconnectedDelivered := false
	for time.Now().Before(deadline) && !reconnectedDelivered {
		if bus.Connected() {
			_ = bus.Publish(ctx, ControlSignal{
				Type:   EventBrandReloaded,
				Origin: "node-remote-2",
				Reason: "after-reconnect",
			})
			select {
			case got := <-gotAfterPanic:
				if got.Type == EventBrandReloaded && got.Reason == "after-reconnect" {
					reconnectedDelivered = true
				}
			case <-time.After(150 * time.Millisecond):
			}
		} else {
			time.Sleep(50 * time.Millisecond)
		}
	}
	if !reconnectedDelivered {
		t.Fatalf("ControlBus did not recover and deliver signal after PG LISTEN backend termination")
	}

	// Close idempotency + post-Close errors.
	if err := bus.Close(); err != nil {
		t.Fatalf("bus.Close: %v", err)
	}
	if err := bus.Close(); err != nil {
		t.Fatalf("second bus.Close: %v", err)
	}
	if bus.Connected() {
		t.Fatalf("expected bus.Connected() == false after Close")
	}
	if err := bus.Start(ctx); !errors.Is(err, ErrBusClosed) {
		t.Fatalf("expected ErrBusClosed on Start after Close, got %v", err)
	}
	if err := bus.Publish(ctx, ControlSignal{Type: EventAuthRevoked}); !errors.Is(err, ErrBusClosed) {
		t.Fatalf("expected ErrBusClosed on Publish after Close, got %v", err)
	}
	bus.Subscribe("*", func(context.Context, ControlSignal) {})()
	bus.dispatch(ctx, ControlSignal{Type: EventAuthRevoked})
}
