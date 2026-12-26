package ha

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func openW0AHATestPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{
			"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
			"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	var lastErr error
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			lastErr = err
			continue
		}
		if err := p.Ping(ctx); err != nil {
			lastErr = err
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skipf("PG17 unreachable: %v", lastErr)
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_w0a_ha_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	u.Path = "/" + dbName
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if _, err := pool.Exec(ctx, `
		CREATE TABLE cluster_nodes (
			node_id           TEXT        PRIMARY KEY,
			peer_url          TEXT        NOT NULL DEFAULT '',
			version           TEXT        NOT NULL DEFAULT '',
			deploy_mode       TEXT        NOT NULL DEFAULT '',
			started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
			last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`); err != nil {
		t.Fatalf("create cluster_nodes: %v", err)
	}
	return pool
}

func TestControlSignal_HMACSignatureSkewAndReplayGuard(t *testing.T) {
	secret := "w0a-cluster-hmac-secret-0123456789abcdef"
	now := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)

	// 1. Unsigned signal must be rejected when clusterSecret is active.
	unsigned := ControlSignal{
		ID:     "sig-unsigned",
		Type:   EventAuthRevoked,
		Origin: "node-a",
		UserID: "user-1",
		SentAt: now,
	}
	if err := VerifyControlSignal(unsigned, secret, now, 5*time.Minute); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature on unsigned signal, got %v", err)
	}

	// 2. Signed signal verifies once, fails with wrong secret, fails outside skew, and fails on replay.
	raw, err := ValidateAndEncodeSigned(ControlSignal{
		ID:     "sig-signed-1",
		Type:   EventAuthRevoked,
		Origin: "node-a",
		UserID: "user-1",
		Reason: "password_reset",
		SentAt: now,
	}, secret)
	if err != nil {
		t.Fatalf("ValidateAndEncodeSigned: %v", err)
	}
	var decoded ControlSignal
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("json.Unmarshal ControlSignal: %v", err)
	}
	if err := VerifyControlSignal(decoded, "wrong-secret", now, 5*time.Minute); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature with wrong secret, got %v", err)
	}
	if err := VerifyControlSignal(decoded, secret, now.Add(10*time.Minute), 5*time.Minute); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature on clock skew > maxSkew, got %v", err)
	}
	if err := VerifyControlSignal(decoded, secret, now.Add(30*time.Second), 5*time.Minute); err != nil {
		t.Fatalf("expected first VerifyControlSignal to succeed, got %v", err)
	}
	if err := VerifyControlSignal(decoded, secret, now.Add(31*time.Second), 5*time.Minute); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected duplicate replay nonce to fail with ErrInvalidSignature, got %v", err)
	}
}

func TestPeerDiscovery_PG17_SignedControlBusAndDynamicTTLEviction(t *testing.T) {
	pool := openW0AHATestPG(t)
	ctx := context.Background()
	secret := "w0a-ha-pg17-shared-secret-key"
	channel := "fdb_w0a_ha"

	peersA := NewPeerRegistry("node-a", "http://10.244.0.11:8080", map[string]string{
		"static-seed": "http://10.244.0.99:8080",
	})
	peersB := NewPeerRegistry("node-b", "http://10.244.0.12:8080", nil)

	busA, err := NewControlBus(BusConfig{DirectPool: pool, NodeID: "node-a", Channel: channel, Peers: peersA, ClusterSecret: secret})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	defer func() { _ = busA.Close() }()
	busB, err := NewControlBus(BusConfig{DirectPool: pool, NodeID: "node-b", Channel: channel, Peers: peersB, ClusterSecret: secret})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	defer func() { _ = busB.Close() }()

	if err := busA.Start(ctx); err != nil {
		t.Fatalf("busA.Start: %v", err)
	}
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("busB.Start: %v", err)
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, 5*time.Second)
	defer waitCancel()
	if err := busA.WaitReady(waitCtx); err != nil {
		t.Fatalf("busA.WaitReady: %v", err)
	}
	if err := busB.WaitReady(waitCtx); err != nil {
		t.Fatalf("busB.WaitReady: %v", err)
	}

	// Forged raw pg_notify without valid HMAC signature MUST be dropped by busB.
	authSignals := make(chan ControlSignal, 4)
	busB.Subscribe(EventAuthRevoked, func(_ context.Context, sig ControlSignal) {
		authSignals <- sig
	})
	_, _ = pool.Exec(ctx, `SELECT pg_notify($1, $2)`, channel, `{"id":"forged-1","type":"auth_revoked","origin":"attacker","user_id":"victim","sent_at":"2026-12-26T01:00:00Z"}`)
	select {
	case unexpected := <-authSignals:
		t.Fatalf("unsigned forged pg_notify should have been dropped, got %+v", unexpected)
	case <-time.After(200 * time.Millisecond):
	}

	// Valid signed Publish from busA MUST be accepted by busB.
	if err := busA.Publish(ctx, ControlSignal{Type: EventAuthRevoked, UserID: "u-valid", Reason: "admin_reset"}); err != nil {
		t.Fatalf("busA.Publish: %v", err)
	}
	select {
	case got := <-authSignals:
		if got.UserID != "u-valid" {
			t.Fatalf("unexpected signal user_id: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for signed signal on busB")
	}

	// Dynamic cluster_nodes discovery without static FDBASE_CLUSTER_PEERS.
	discA, err := StartPeerDiscovery(ctx, PeerDiscoveryConfig{
		Pool: pool, Bus: busA, Peers: peersA, NodeID: "node-a",
		PeerURL: "http://10.244.0.11:8080", Version: "0.10.0", DeployMode: "kubernetes",
		Interval: 10 * time.Second, TTL: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("StartPeerDiscovery A: %v", err)
	}
	defer func() { _ = discA.Close(ctx) }()

	discB, err := StartPeerDiscovery(ctx, PeerDiscoveryConfig{
		Pool: pool, Bus: busB, Peers: peersB, NodeID: "node-b",
		PeerURL: "http://10.244.0.12:8080", Version: "0.10.0", DeployMode: "kubernetes",
		Interval: 10 * time.Second, TTL: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("StartPeerDiscovery B: %v", err)
	}

	if err := discA.SyncOnce(ctx, false); err != nil {
		t.Fatalf("discA.SyncOnce: %v", err)
	}
	gotURLB, ok := peersA.ResolvePeerURL("node-b")
	if !ok || gotURLB != "http://10.244.0.12:8080" {
		t.Fatalf("expected peersA to discover dynamic node-b URL, got %q (ok=%v)", gotURLB, ok)
	}

	// Simulate stale dynamic ghost node & verify TTL eviction preserves static-seed.
	if _, err := pool.Exec(ctx, `
		INSERT INTO cluster_nodes (node_id, peer_url, version, deploy_mode, started_at, last_heartbeat_at)
		VALUES ('node-ghost', 'http://10.244.0.88:8080', '0.10.0', 'kubernetes', now() - interval '10 minutes', now() - interval '10 minutes')
	`); err != nil {
		t.Fatalf("insert ghost node: %v", err)
	}
	peersA.UpsertPeerMeta("node-ghost", "http://10.244.0.88:8080", "0.10.0", "kubernetes")
	if err := discA.SyncOnce(ctx, false); err != nil {
		t.Fatalf("discA.SyncOnce eviction: %v", err)
	}
	if _, stillThere := peersA.ResolvePeerURL("node-ghost"); stillThere {
		t.Fatalf("expected expired dynamic peer node-ghost to be evicted after TTL")
	}
	if _, staticOK := peersA.ResolvePeerURL("static-seed"); !staticOK {
		t.Fatalf("expected static peer static-seed to remain intact")
	}

	// Graceful Close removes node-b from cluster_nodes and notifies peersA.
	if err := discB.Close(ctx); err != nil {
		t.Fatalf("discB.Close: %v", err)
	}
	if err := discA.SyncOnce(ctx, false); err != nil {
		t.Fatalf("discA.SyncOnce post-close: %v", err)
	}
	if _, bStillThere := peersA.ResolvePeerURL("node-b"); bStillThere {
		t.Fatalf("expected closed peer node-b to be removed from peersA")
	}
}
