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
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestComputeUnitHelpersAndNilGuards(t *testing.T) {
	ctx := context.Background()

	// mapPGError branches.
	if mapPGError(nil, "n") != nil {
		t.Fatalf("mapPGError(nil) must return nil")
	}
	if !errors.Is(mapPGError(pgx.ErrNoRows, "n"), ErrNotFound) {
		t.Fatalf("expected ErrNotFound for pgx.ErrNoRows")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505", ConstraintName: "uq"}, "n"), ErrConflict) {
		t.Fatalf("expected ErrConflict for 23505")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23503", ConstraintName: "fk"}, "n"), ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23503")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23514", ConstraintName: "chk"}, "n"), ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23514")
	}
	if err := mapPGError(errors.New("boom"), "n"); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("expected wrapped generic error, got %v", err)
	}

	// clampLimit & ClampLeaseTTL.
	if clampLimit(0, 50, 200) != 50 || clampLimit(999, 50, 200) != 200 || clampLimit(15, 50, 200) != 15 {
		t.Fatalf("unexpected clampLimit behavior")
	}
	if ClampLeaseTTL(0) != DefaultComputeLeaseTTL || ClampLeaseTTL(time.Second) != MinComputeLeaseTTL ||
		ClampLeaseTTL(time.Hour) != MaxComputeLeaseTTL || ClampLeaseTTL(60*time.Second) != 60*time.Second {
		t.Fatalf("unexpected ClampLeaseTTL behavior")
	}

	// Nil tx & nil pool guards.
	if err := RevokeNodesByOwnerTx(ctx, nil, uuid.NewString(), time.Now()); err != nil {
		t.Fatalf("RevokeNodesByOwnerTx nil tx must be no-op, got %v", err)
	}
	svc := NewService(Config{})
	if _, err := svc.GetNodeBySlug(ctx, uuid.NewString(), "s"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("GetNodeBySlug nil pool: %v", err)
	}
	if _, err := svc.UpdateNodeCapabilities(ctx, "s", UpdateNodeCapabilitiesInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("UpdateNodeCapabilities nil pool: %v", err)
	}
	if _, err := svc.RevokeNodesByOwner(ctx, uuid.NewString(), uuid.NewString()); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RevokeNodesByOwner nil pool: %v", err)
	}
	if err := svc.DeleteNode(ctx, uuid.NewString(), uuid.NewString(), "admin", "s"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("DeleteNode nil pool: %v", err)
	}
	if _, err := svc.HeartbeatNodeByToken(ctx, "tok", HeartbeatNodeInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("HeartbeatNodeByToken nil pool: %v", err)
	}
	if _, err := svc.ReapExpiredNodes(ctx); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ReapExpiredNodes nil pool: %v", err)
	}
	if _, err := svc.ReapStaleNodes(ctx, time.Now()); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ReapStaleNodes nil pool: %v", err)
	}
}

func TestComputeService_PG17ComprehensiveLifecycleAndValidation(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 compute coverage test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_cmpcov_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	var orgID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("query orgID: %v", err)
	}

	userA := uuid.NewString()
	userB := uuid.NewString()
	for idx, uid := range []string{userA, userB} {
		if _, err := pool.Exec(ctx, `
			INSERT INTO users (id, org_id, username, display_name, email, role, status)
			VALUES ($1::uuid, $2::uuid, $3, $3, $4, 'member', 'active')
		`, uid, orgID, fmt.Sprintf("user%d", idx), fmt.Sprintf("u%d@test.local", idx)); err != nil {
			t.Fatalf("insert user %d: %v", idx, err)
		}
	}

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()
	var reapedEvents atomic.Int32
	sub, _ := bus.Subscribe(EventComputeNodeReaped, func(context.Context, drivers.Event) {
		reapedEvents.Add(1)
	})
	defer sub.Unsubscribe()

	svc := NewService(Config{Pool: pool, EventBus: bus})

	// 1. EnrollComputeNode validation errors.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad orgID expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: orgID, ActorRole: "admin", Scope: NodeScopeOrg, Slug: "BAD--SLUG"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: orgID, ActorRole: "admin", Scope: NodeScopeOrg, Slug: "n1", Kind: "invalid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad kind expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: orgID, ActorRole: "admin", Scope: NodeScopeOrg, Slug: "n1", RuntimeDriver: "qemu"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad driver expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: orgID, ActorRole: "admin", Scope: NodeScopeOrg, Slug: "n1", Transport: "pigeon"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad transport expected ErrInvalidInput, got %v", err)
	}
	// Non-admin enrolling org-wide node -> ErrPermissionDenied.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{OrgID: orgID, ActorUserID: userA, ActorRole: "member", Scope: NodeScopeOrg, Slug: "org-gpu", Kind: NodeKindRemoteGPU}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("non-admin org-wide enroll expected ErrPermissionDenied, got %v", err)
	}

	// Enroll personal node (owned by userA) and org-wide node (by admin).
	enrPersonal, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: userA,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		OwnerUserID: userA,
		Slug:        "alice-mac",
		Name:        "Alice Mac",
		Kind:        NodeKindDesktopLocal,
		Transport:   NodeTransportReverseWS,
	})
	if err != nil || enrPersonal.NodeToken == "" {
		t.Fatalf("EnrollComputeNode personal failed: (%+v, %v)", enrPersonal, err)
	}
	enrOrg, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:     orgID,
		ActorRole: "admin",
		Scope:     NodeScopeOrg,
		Slug:      "gpu-cluster-1",
		Name:      "GPU Cluster 1",
		Kind:      NodeKindRemoteGPU,
	})
	if err != nil || enrOrg.NodeToken == "" {
		t.Fatalf("EnrollComputeNode org-wide failed: (%+v, %v)", enrOrg, err)
	}

	// 2. VerifyNodeToken validation & valid check (empty slug resolves by token; mismatched slug fails).
	if nByTok, err := svc.VerifyNodeToken(ctx, "", enrPersonal.NodeToken); err != nil || nByTok.Slug != "alice-mac" {
		t.Fatalf("empty slug VerifyNodeToken should resolve node by token: (%+v, %v)", nByTok, err)
	}
	if _, err := svc.VerifyNodeToken(ctx, "wrong-slug", enrPersonal.NodeToken); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("mismatched slug VerifyNodeToken: %v", err)
	}
	if _, err := svc.VerifyNodeToken(ctx, "alice-mac", "wrong-prefix"); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("wrong prefix VerifyNodeToken: %v", err)
	}
	if _, err := svc.VerifyNodeToken(ctx, "alice-mac", NodeTokenPrefix+strings.Repeat("a", 32)); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("wrong token VerifyNodeToken: %v", err)
	}
	verified, err := svc.VerifyNodeToken(ctx, "alice-mac", enrPersonal.NodeToken)
	if err != nil || verified.Slug != "alice-mac" {
		t.Fatalf("VerifyNodeToken valid failed: (%+v, %v)", verified, err)
	}

	// 3. GetNodeBySlug & UpdateNodeCapabilities (including ConnectedControlNode set + conditional clear).
	if _, err := svc.GetNodeBySlug(ctx, "bad", "alice-mac"); err == nil {
		t.Fatalf("GetNodeBySlug bad orgID expected error")
	}
	if gotNoOrg, err := svc.GetNodeBySlug(ctx, "", "alice-mac"); err != nil || gotNoOrg.ID != enrPersonal.Node.ID {
		t.Fatalf("GetNodeBySlug without orgID: (%+v, %v)", gotNoOrg, err)
	}
	if _, err := svc.GetNodeBySlug(ctx, orgID, "  "); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetNodeBySlug empty slug: %v", err)
	}
	if _, err := svc.GetNodeBySlug(ctx, orgID, "missing-node"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetNodeBySlug missing: %v", err)
	}
	gotNode, err := svc.GetNodeBySlug(ctx, orgID, "alice-mac")
	if err != nil || gotNode.ID != enrPersonal.Node.ID {
		t.Fatalf("GetNodeBySlug valid: (%+v, %v)", gotNode, err)
	}

	if _, err := svc.UpdateNodeCapabilities(ctx, "", UpdateNodeCapabilitiesInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateNodeCapabilities empty slug: %v", err)
	}
	if _, err := svc.UpdateNodeCapabilities(ctx, "missing", UpdateNodeCapabilitiesInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UpdateNodeCapabilities missing: %v", err)
	}
	ctrlNodeA := "ctrl-node-a"
	updCaps, err := svc.UpdateNodeCapabilities(ctx, "alice-mac", UpdateNodeCapabilitiesInput{
		Name:                 "Alice Mac Studio",
		Capabilities:         map[string]any{"gpu": "apple-m4"},
		InstalledAgents:      []InstalledAgentInfo{{ID: "pi", Available: true}},
		LocalModels:          []LocalModelServerInfo{{Engine: "mlx", Models: []string{"qwen2.5"}}},
		MaxSlots:             4,
		ActiveSlots:          1,
		Status:               NodeStatusOnline,
		ConnectedControlNode: &ctrlNodeA,
	})
	if err != nil || len(updCaps.InstalledAgents) != 1 || len(updCaps.LocalModels) != 1 || updCaps.Labels["connected_control_node"] != "ctrl-node-a" {
		t.Fatalf("UpdateNodeCapabilities valid failed: (%+v, %v)", updCaps, err)
	}
	// Conditional clear with non-matching ClearIfControlNode preserves connected_control_node; matching clears it.
	emptyCtrl := ""
	keptCtrl, err := svc.UpdateNodeCapabilities(ctx, "alice-mac", UpdateNodeCapabilitiesInput{
		ConnectedControlNode: &emptyCtrl,
		ClearIfControlNode:   "stale-ctrl-node",
	})
	if err != nil || keptCtrl.Labels["connected_control_node"] != "ctrl-node-a" {
		t.Fatalf("stale ClearIfControlNode must preserve connected_control_node, got (%+v, %v)", keptCtrl, err)
	}
	clearedCtrl, err := svc.UpdateNodeCapabilities(ctx, "alice-mac", UpdateNodeCapabilitiesInput{
		ConnectedControlNode: &emptyCtrl,
		ClearIfControlNode:   "ctrl-node-a",
	})
	if err != nil || clearedCtrl.Labels["connected_control_node"] != nil {
		t.Fatalf("matching ClearIfControlNode must clear connected_control_node, got (%+v, %v)", clearedCtrl, err)
	}

	// 4. HeartbeatNodeByToken & HeartbeatNode edge cases.
	if _, err := svc.HeartbeatNodeByToken(ctx, "bad", HeartbeatNodeInput{Slug: "alice-mac"}); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("HeartbeatNodeByToken bad token: %v", err)
	}
	hbTok, err := svc.HeartbeatNodeByToken(ctx, enrPersonal.NodeToken, HeartbeatNodeInput{
		Slug:        "alice-mac",
		Status:      NodeStatusOnline,
		ActiveSlots: 2,
		LeaseTTL:    60 * time.Second,
	})
	if err != nil || hbTok.ActiveSlots != 2 {
		t.Fatalf("HeartbeatNodeByToken valid failed: (%+v, %v)", hbTok, err)
	}

	// 5. ListNodes with all filter combinations (OwnerUserID, IncludeOrgWide, Kind, Status, NoLimit, Limit).
	listOwnerOnly, err := svc.ListNodes(ctx, ListNodesFilter{
		OrgID:          orgID,
		OwnerUserID:    userA,
		IncludeOrgWide: false,
		Kind:           NodeKindDesktopLocal,
		Status:         NodeStatusOnline,
		Limit:          10,
	})
	if err != nil || len(listOwnerOnly) != 1 || listOwnerOnly[0].Slug != "alice-mac" {
		t.Fatalf("ListNodes owner-only: (%+v, %v)", listOwnerOnly, err)
	}
	listWithOrgWide, err := svc.ListNodes(ctx, ListNodesFilter{
		OrgID:          orgID,
		OwnerUserID:    userA,
		IncludeOrgWide: true,
		NoLimit:        true,
	})
	if err != nil || len(listWithOrgWide) != 2 {
		t.Fatalf("ListNodes with org-wide: len=%d err=%v", len(listWithOrgWide), err)
	}

	// 6. ReapExpiredNodes after backdating lease_expires_at on gpu-cluster-1.
	if _, err := pool.Exec(ctx, `UPDATE compute_nodes SET status='online', lease_expires_at = now() - interval '5 minutes' WHERE slug = 'gpu-cluster-1'`); err != nil {
		t.Fatal(err)
	}
	reapedCnt, err := svc.ReapExpiredNodes(ctx)
	if err != nil || reapedCnt != 1 || reapedEvents.Load() != 1 {
		t.Fatalf("ReapExpiredNodes expected 1 reaped + 1 event, got count=%d events=%d err=%v", reapedCnt, reapedEvents.Load(), err)
	}

	// 7. RevokeNodesByOwnerTx inside real transaction + RevokeNodesByOwner (both org-scoped & cross-org + errors).
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := RevokeNodesByOwnerTx(ctx, tx, "bad-uuid", time.Now().UTC()); !errors.Is(err, ErrInvalidInput) {
		_ = tx.Rollback(ctx)
		t.Fatalf("RevokeNodesByOwnerTx bad uuid: %v", err)
	}
	if err := RevokeNodesByOwnerTx(ctx, tx, userA, time.Now().UTC()); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("RevokeNodesByOwnerTx valid: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	// Token must now be rejected after RevokeNodesByOwnerTx!
	if _, err := svc.VerifyNodeToken(ctx, "alice-mac", enrPersonal.NodeToken); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("expected revoked node token to fail verification, got %v", err)
	}

	if _, err := svc.RevokeNodesByOwner(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RevokeNodesByOwner bad userID: %v", err)
	}
	if _, err := svc.RevokeNodesByOwner(ctx, "bad", userA); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RevokeNodesByOwner bad orgID: %v", err)
	}
	if slugs, err := svc.RevokeNodesByOwner(ctx, "", userA); err != nil || len(slugs) != 1 {
		t.Fatalf("RevokeNodesByOwner cross-org: (%v, %v)", slugs, err)
	}
	if slugs, err := svc.RevokeNodesByOwner(ctx, orgID, userA); err != nil || len(slugs) != 1 {
		t.Fatalf("RevokeNodesByOwner org-scoped: (%v, %v)", slugs, err)
	}

	// 8. DeleteNode RBAC & error paths.
	if err := svc.DeleteNode(ctx, "bad", userA, "member", "alice-mac"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteNode bad orgID: %v", err)
	}
	if err := svc.DeleteNode(ctx, orgID, userA, "member", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteNode empty slug: %v", err)
	}
	if err := svc.DeleteNode(ctx, orgID, userA, "admin", "no-such-node"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteNode missing: %v", err)
	}
	if err := svc.DeleteNode(ctx, orgID, userB, "member", "alice-mac"); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("other member DeleteNode expected ErrPermissionDenied, got %v", err)
	}
	if err := svc.DeleteNode(ctx, orgID, userA, "member", "alice-mac"); err != nil {
		t.Fatalf("owner DeleteNode personal node failed: %v", err)
	}
	if err := svc.DeleteNode(ctx, orgID, userA, "admin", "gpu-cluster-1"); err != nil {
		t.Fatalf("admin DeleteNode org-wide node failed: %v", err)
	}
}
