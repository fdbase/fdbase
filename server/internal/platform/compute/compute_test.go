package compute

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestNodeValidators(t *testing.T) {
	for _, k := range []string{NodeKindEmbedded, NodeKindServer, NodeKindDesktopLocal, NodeKindRemoteGPU, NodeKindK8s} {
		if !IsValidNodeKind(k) {
			t.Errorf("expected valid node kind %q", k)
		}
	}
	if IsValidNodeKind("invalid") {
		t.Errorf("expected invalid node kind rejected")
	}

	for _, d := range []string{RuntimeDriverProcess, RuntimeDriverDocker, RuntimeDriverPodman, RuntimeDriverRunsc, RuntimeDriverK8s} {
		if !IsValidRuntimeDriver(d) {
			t.Errorf("expected valid runtime driver %q", d)
		}
	}
	if IsValidRuntimeDriver("qemu") {
		t.Errorf("expected unsupported runtime driver rejected")
	}

	for _, st := range []string{NodeStatusOnline, NodeStatusDraining, NodeStatusOffline} {
		if !IsValidNodeStatus(st) {
			t.Errorf("expected valid node status %q", st)
		}
	}
	if IsValidNodeStatus("unknown") {
		t.Errorf("expected invalid node status rejected")
	}

	for _, tr := range []string{NodeTransportHeartbeatOnly, NodeTransportReverseWS, NodeTransportNetmeshHTTP} {
		if !IsValidNodeTransport(tr) {
			t.Errorf("expected valid transport %q", tr)
		}
	}
	if IsValidNodeTransport("carrier_pigeon") {
		t.Errorf("expected invalid transport rejected")
	}
}

func TestGenerateNodeTokenAndHelpers(t *testing.T) {
	raw, hash, err := generateNodeToken()
	if err != nil {
		t.Fatalf("generateNodeToken failed: %v", err)
	}
	if !strings.HasPrefix(raw, NodeTokenPrefix) {
		t.Fatalf("expected prefix %q, got %q", NodeTokenPrefix, raw)
	}
	if len(hash) != sha256.Size {
		t.Fatalf("expected 32-byte sha256 hash, got %d", len(hash))
	}
	want := sha256.Sum256([]byte(raw))
	if subtle.ConstantTimeCompare(hash, want[:]) != 1 {
		t.Fatalf("returned hash does not match SHA-256 of raw token")
	}

	if !isAdminOrOwnerRole("ADMIN") || !isAdminOrOwnerRole(" owner ") || isAdminOrOwnerRole("member") {
		t.Fatalf("unexpected isAdminOrOwnerRole behavior")
	}
	if err := validateResourceSlug("alice-mac-01"); err != nil {
		t.Fatalf("expected valid slug, got %v", err)
	}
	if err := validateResourceSlug("bad--slug"); err == nil {
		t.Fatalf("expected double-dash slug rejected")
	}
}

func TestNilPoolReturnsDatabaseRequired(t *testing.T) {
	svc := NewService(Config{})
	ctx := context.Background()
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("EnrollComputeNode nil pool: got %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListNodes(ctx, ListNodesFilter{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListNodes nil pool: got %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.HeartbeatNode(ctx, HeartbeatNodeInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("HeartbeatNode nil pool: got %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.VerifyNodeToken(ctx, "a", "fdbnode_12345678901234567890"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("VerifyNodeToken nil pool: got %v, want ErrDatabaseRequired", err)
	}
}

func TestComputeService_CoreMigrationsOnly_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 compute service test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_compute_pkg_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	// Apply ONLY core migrations (0001..0004) — no devstudio migrations.
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	var orgID, ownerID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Fatalf("lookup default org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users WHERE org_id = $1::uuid LIMIT 1`, orgID).Scan(&ownerID); err != nil {
		t.Fatalf("lookup default user: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	svc := NewService(Config{Pool: pool, EventBus: bus})

	slug := "core-node-" + uuid.NewString()[:8]
	enrolled, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: ownerID,
		ActorRole:   "owner",
		Scope:       NodeScopePersonal,
		Slug:        slug,
		Name:        "Core Test Node",
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode: %v", err)
	}

	verified, err := svc.VerifyNodeToken(ctx, slug, enrolled.NodeToken)
	if err != nil || verified.Slug != slug {
		t.Fatalf("VerifyNodeToken failed: node=%+v err=%v", verified, err)
	}

	baseNow := time.Now().UTC().Truncate(time.Second)
	if _, err := svc.HeartbeatNode(ctx, HeartbeatNodeInput{
		OrgID:       orgID,
		OwnerUserID: ownerID,
		Slug:        slug,
		Kind:        NodeKindDesktopLocal,
		ActiveSlots: 2,
		LeaseTTL:    5 * time.Second,
		Now:         baseNow,
	}); err != nil {
		t.Fatalf("HeartbeatNode: %v", err)
	}

	nodes, err := svc.ListNodes(ctx, ListNodesFilter{OrgID: orgID})
	if err != nil || len(nodes) != 1 || nodes[0].Status != NodeStatusOnline {
		t.Fatalf("ListNodes unexpected: %+v err=%v", nodes, err)
	}

	reaped, err := svc.ReapStaleNodes(ctx, baseNow.Add(15*time.Second))
	if err != nil || len(reaped) != 1 || reaped[0].Status != NodeStatusOffline {
		t.Fatalf("ReapStaleNodes unexpected: %+v err=%v", reaped, err)
	}

	if err := svc.DeleteNode(ctx, orgID, ownerID, "owner", slug); err != nil {
		t.Fatalf("DeleteNode: %v", err)
	}
}
