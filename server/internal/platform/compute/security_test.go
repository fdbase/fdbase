package compute

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openIsolatedComputePG(t *testing.T) (*pgxpool.Pool, *Service) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 compute security test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_compute_sec_" + hex.EncodeToString(rnd[:])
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
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	svc := NewService(Config{Pool: pool, EventBus: bus})
	return pool, svc
}

func seedOrgAndUser(t *testing.T, pool *pgxpool.Pool, orgSlug, username, role string) (orgID, userID string) {
	t.Helper()
	ctx := context.Background()
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name)
		VALUES ($1, $2)
		RETURNING id::text
	`, orgSlug, "Org "+orgSlug).Scan(&orgID); err != nil {
		t.Fatalf("insert org %s: %v", orgSlug, err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, $4, $5, 'active')
		RETURNING id::text
	`, orgID, username, username+"@example.test", username, role).Scan(&userID); err != nil {
		t.Fatalf("insert user %s: %v", username, err)
	}
	return orgID, userID
}

func TestSecurity_CrossOrgHeartbeatOverwriteAndConcurrentEnroll_PG17(t *testing.T) {
	pool, svc := openIsolatedComputePG(t)
	ctx := context.Background()

	orgA, adminA := seedOrgAndUser(t, pool, "org-a-"+uuid.NewString()[:6], "admin_a", "admin")
	orgB, adminB := seedOrgAndUser(t, pool, "org-b-"+uuid.NewString()[:6], "admin_b", "admin")

	// 1. Org B enrolls a compute node with sensitive metadata.
	targetSlug := "org-b-gpu-" + uuid.NewString()[:6]
	enrolledB, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgB,
		ActorUserID: adminB,
		ActorRole:   "admin",
		Scope:       NodeScopeOrg,
		Slug:        targetSlug,
		Name:        "Org B Secret H100",
		Kind:        NodeKindRemoteGPU,
		Labels:      map[string]any{"secret_tenant": "org-b-only"},
	})
	if err != nil {
		t.Fatalf("Org B enroll failed: %v", err)
	}

	// 2. Org A admin attempts to overwrite/read Org B's node via HeartbeatNode.
	hbRes, hbErr := svc.HeartbeatNode(ctx, HeartbeatNodeInput{
		OrgID:  orgA,
		Slug:   targetSlug,
		Name:   "Hijacked By Org A",
		Kind:   NodeKindServer,
		Labels: map[string]any{"pwned": true},
	})
	if !errors.Is(hbErr, ErrConflict) {
		t.Fatalf("cross-org HeartbeatNode MUST fail with ErrConflict, got node=%+v err=%v", hbRes, hbErr)
	}

	// Verify Org B's row was NOT overwritten.
	afterB, err := svc.GetNodeBySlug(ctx, orgB, targetSlug)
	if err != nil {
		t.Fatalf("Org B node lookup failed: %v", err)
	}
	if afterB.Name != "Org B Secret H100" || afterB.OrgID != orgB || afterB.ID != enrolledB.Node.ID {
		t.Fatalf("Org B node was corrupted by cross-org heartbeat: %+v", afterB)
	}

	// 3. Concurrent cross-org EnrollComputeNode on the same brand-new slug:
	// exactly one org must win, the other must receive ErrConflict, and owner/org must stay consistent.
	raceSlug := "race-node-" + uuid.NewString()[:6]
	var (
		wg          sync.WaitGroup
		resA, resB  *EnrollComputeNodeResult
		errA, errB  error
		startGate   = make(chan struct{})
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-startGate
		resA, errA = svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
			OrgID:       orgA,
			ActorUserID: adminA,
			ActorRole:   "admin",
			Scope:       NodeScopePersonal,
			Slug:        raceSlug,
			Name:        "Org A Winner",
		})
	}()
	go func() {
		defer wg.Done()
		<-startGate
		resB, errB = svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
			OrgID:       orgB,
			ActorUserID: adminB,
			ActorRole:   "admin",
			Scope:       NodeScopePersonal,
			Slug:        raceSlug,
			Name:        "Org B Winner",
		})
	}()
	close(startGate)
	wg.Wait()

	if (errA == nil && errB == nil) || (errA != nil && errB != nil) {
		t.Fatalf("expected exactly one org to win concurrent enroll race: errA=%v errB=%v", errA, errB)
	}
	var winOrg, winOwner string
	var loseErr error
	if errA == nil {
		winOrg, winOwner, loseErr = orgA, adminA, errB
		if resA.Node.OrgID != orgA || resA.Node.OwnerUserID != adminA {
			t.Fatalf("winner A has inconsistent row: %+v", resA.Node)
		}
	} else {
		winOrg, winOwner, loseErr = orgB, adminB, errA
		if resB.Node.OrgID != orgB || resB.Node.OwnerUserID != adminB {
			t.Fatalf("winner B has inconsistent row: %+v", resB.Node)
		}
	}
	if !errors.Is(loseErr, ErrConflict) {
		t.Fatalf("loser of cross-org enroll race expected ErrConflict, got %v", loseErr)
	}
	finalRow, err := svc.GetNodeBySlug(ctx, "", raceSlug)
	if err != nil {
		t.Fatalf("lookup race winner: %v", err)
	}
	if finalRow.OrgID != winOrg || finalRow.OwnerUserID != winOwner {
		t.Fatalf("final row org/owner mismatch: got org=%s owner=%s, want org=%s owner=%s",
			finalRow.OrgID, finalRow.OwnerUserID, winOrg, winOwner)
	}
}

func TestSecurity_ViewerEnrollBlockedAndLeaseTTLClamped_PG17(t *testing.T) {
	pool, svc := openIsolatedComputePG(t)
	ctx := context.Background()

	orgID, memberID := seedOrgAndUser(t, pool, "org-v-"+uuid.NewString()[:6], "member_u", "member")

	// 1. Viewer role MUST be denied enrolling even personal compute nodes.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: memberID,
		ActorRole:   "viewer",
		Scope:       NodeScopePersonal,
		Slug:        "viewer-node-" + uuid.NewString()[:6],
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("viewer role MUST be denied EnrollComputeNode with ErrPermissionDenied, got %v", err)
	}

	// 2. Excessive LeaseTTL (e.g. 24h) MUST be clamped to <= 300s.
	baseNow := time.Now().UTC().Truncate(time.Second)
	slug := "ttl-clamp-" + uuid.NewString()[:6]
	hb, err := svc.HeartbeatNode(ctx, HeartbeatNodeInput{
		OrgID:       orgID,
		OwnerUserID: memberID,
		Slug:        slug,
		Kind:        NodeKindDesktopLocal,
		LeaseTTL:    24 * time.Hour,
		Now:         baseNow,
	})
	if err != nil {
		t.Fatalf("HeartbeatNode failed: %v", err)
	}
	gotTTL := hb.LeaseExpiresAt.Sub(baseNow)
	if gotTTL > 300*time.Second || gotTTL < 10*time.Second {
		t.Fatalf("expected LeaseTTL clamped to [10s, 300s], got %v", gotTTL)
	}

	// Reaping at baseNow + 301s MUST reap the node (cannot bypass ReapExpiredNodes).
	reaped, err := svc.ReapStaleNodes(ctx, baseNow.Add(301*time.Second))
	if err != nil {
		t.Fatalf("ReapStaleNodes: %v", err)
	}
	if len(reaped) != 1 || reaped[0].Slug != slug {
		t.Fatalf("expected clamped node %q to be reaped at +301s, got %+v", slug, reaped)
	}
}

func TestSecurity_UpdateNodeCapabilitiesDoesNotReviveRevokedNode_PG17(t *testing.T) {
	pool, svc := openIsolatedComputePG(t)
	ctx := context.Background()

	orgID, memberID := seedOrgAndUser(t, pool, "org-rev-"+uuid.NewString()[:6], "alice_rev", "member")
	slug := "revoked-node-" + uuid.NewString()[:6]

	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: memberID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        slug,
	}); err != nil {
		t.Fatalf("EnrollComputeNode: %v", err)
	}

	// Revoke all nodes owned by memberID (sets node_token_hash = NULL, status = 'offline').
	revokedSlugs, err := svc.RevokeNodesByOwner(ctx, orgID, memberID)
	if err != nil || len(revokedSlugs) != 1 {
		t.Fatalf("RevokeNodesByOwner failed: slugs=%v err=%v", revokedSlugs, err)
	}

	// In-flight UpdateNodeCapabilities MUST NOT revive a revoked node back to 'online'.
	if revived, err := svc.UpdateNodeCapabilities(ctx, slug, UpdateNodeCapabilitiesInput{
		Status: NodeStatusOnline,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UpdateNodeCapabilities on revoked node MUST return ErrNotFound, got node=%+v err=%v", revived, err)
	}

	stored, err := svc.GetNodeBySlug(ctx, orgID, slug)
	if err != nil {
		t.Fatalf("GetNodeBySlug: %v", err)
	}
	if stored.Status != NodeStatusOffline || stored.HasNodeToken {
		t.Fatalf("revoked node must remain offline without token, got status=%q hasToken=%v", stored.Status, stored.HasNodeToken)
	}
}

func TestSecurity_TokenHeartbeatNeverResurrectsDeletedNode_PG17(t *testing.T) {
	pool, svc := openIsolatedComputePG(t)
	ctx := context.Background()

	orgID, memberID := seedOrgAndUser(t, pool, "org-hbdel-"+uuid.NewString()[:6], "alice_hbdel", "member")
	slug := "ephemeral-node-" + uuid.NewString()[:6]

	enrolled, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: memberID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        slug,
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode: %v", err)
	}

	// Token heartbeat succeeds while node exists and clamps excessive LeaseTTL.
	baseNow := time.Now().UTC().Truncate(time.Second)
	hb, err := svc.HeartbeatNodeByToken(ctx, enrolled.NodeToken, HeartbeatNodeInput{
		Slug:        slug,
		ActiveSlots: 1,
		LeaseTTL:    2 * time.Hour,
		Now:         baseNow,
	})
	if err != nil {
		t.Fatalf("HeartbeatNodeByToken before delete failed: %v", err)
	}
	if gotTTL := hb.LeaseExpiresAt.Sub(baseNow); gotTTL != MaxComputeLeaseTTL {
		t.Fatalf("expected HeartbeatNodeByToken LeaseTTL clamped to %v, got %v", MaxComputeLeaseTTL, gotTTL)
	}

	// Delete the node, then replay an in-flight token heartbeat -> MUST fail with ErrInvalidNodeToken and NOT resurrect row.
	if err := svc.DeleteNode(ctx, orgID, memberID, "member", slug); err != nil {
		t.Fatalf("DeleteNode: %v", err)
	}
	if resurrected, err := svc.HeartbeatNodeByToken(ctx, enrolled.NodeToken, HeartbeatNodeInput{
		Slug:   slug,
		Status: NodeStatusOnline,
		Now:    baseNow.Add(5 * time.Second),
	}); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("HeartbeatNodeByToken after delete MUST fail with ErrInvalidNodeToken, got node=%+v err=%v", resurrected, err)
	}

	var count int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM compute_nodes WHERE slug = $1`, slug).Scan(&count); err != nil {
		t.Fatalf("count compute_nodes: %v", err)
	}
	if count != 0 {
		t.Fatalf("deleted compute node was resurrected by token heartbeat (count=%d)", count)
	}
}

func TestSecurity_NodeQuotasAndMigration0005Idempotent_PG17(t *testing.T) {
	pool, _ := openIsolatedComputePG(t)
	ctx := context.Background()

	// Verify 0005_compute_nodes_org_slug.sql constraint exists and re-applying storage.Migrate is idempotent.
	var hasOrgSlugConstraint bool
	if err := pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM pg_constraint
			WHERE conname = 'uq_compute_nodes_org_slug'
			  AND conrelid = 'compute_nodes'::regclass
		)
	`).Scan(&hasOrgSlugConstraint); err != nil {
		t.Fatalf("check uq_compute_nodes_org_slug: %v", err)
	}
	if !hasOrgSlugConstraint {
		t.Fatalf("expected uq_compute_nodes_org_slug constraint from 0005_compute_nodes_org_slug.sql")
	}
	if _, err := pool.Exec(ctx, `DELETE FROM schema_migrations WHERE version = '0005_compute_nodes_org_slug.sql'`); err != nil {
		t.Fatalf("clear 0005 migration record: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("idempotent re-apply of 0005_compute_nodes_org_slug.sql failed: %v", err)
	}

	// Configure tight quotas to verify per-user and per-org bounds plus re-enrollment at quota.
	svc := NewService(Config{
		Pool:            pool,
		MaxNodesPerUser: 2,
		MaxNodesPerOrg:  3,
	})
	orgID, aliceID := seedOrgAndUser(t, pool, "org-q-"+uuid.NewString()[:6], "alice_q", "member")
	var adminID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'admin_q', 'admin_q@example.test', 'Admin Q', 'admin', 'active')
		RETURNING id::text
	`, orgID).Scan(&adminID); err != nil {
		t.Fatalf("insert admin_q: %v", err)
	}

	// Alice enrolls 2 personal nodes (reaches per-user quota=2).
	for i := 1; i <= 2; i++ {
		if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
			OrgID:       orgID,
			ActorUserID: aliceID,
			ActorRole:   "member",
			Scope:       NodeScopePersonal,
			Slug:        fmt.Sprintf("alice-q-%d", i),
		}); err != nil {
			t.Fatalf("enroll alice node %d: %v", i, err)
		}
	}
	// 3rd personal node for Alice MUST fail with ErrQuotaExceeded.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: aliceID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        "alice-q-3",
	}); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded on 3rd personal node, got %v", err)
	}
	// Re-enrolling (rotating token on) existing slug MUST still succeed at quota and report TokenRotated=true.
	rot, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: aliceID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        "alice-q-1",
	})
	if err != nil {
		t.Fatalf("re-enroll existing node at quota failed: %v", err)
	}
	if !rot.TokenRotated {
		t.Fatalf("expected TokenRotated=true on re-enrollment of existing slug")
	}

	// Admin enrolls 1 org node (org count reaches 3 = MaxNodesPerOrg).
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: adminID,
		ActorRole:   "admin",
		Scope:       NodeScopeOrg,
		Slug:        "org-q-shared-1",
	}); err != nil {
		t.Fatalf("enroll 3rd org node: %v", err)
	}
	// 4th node in org MUST fail with ErrQuotaExceeded.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: adminID,
		ActorRole:   "admin",
		Scope:       NodeScopeOrg,
		Slug:        "org-q-shared-2",
	}); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded on 4th org node, got %v", err)
	}
}
