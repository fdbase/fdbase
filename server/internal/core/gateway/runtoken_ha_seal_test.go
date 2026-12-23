package gateway

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

func TestRunTokenManager_RevokeUser_HABroadcastAndClockSkew(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = "postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Skipf("PG17 unavailable: %v", err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("PG17 ping failed: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	chName := "fdb_rtu_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	busA, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool: pool,
		NodeID:     "node-a",
		Channel:    chName,
	})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	busB, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool: pool,
		NodeID:     "node-b",
		Channel:    chName,
	})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	if err := busA.Start(ctx); err != nil {
		t.Fatalf("start busA: %v", err)
	}
	defer busA.Close()
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("start busB: %v", err)
	}
	defer busB.Close()
	if err := busA.WaitReady(ctx); err != nil {
		t.Fatalf("busA WaitReady: %v", err)
	}
	if err := busB.WaitReady(ctx); err != nil {
		t.Fatalf("busB WaitReady: %v", err)
	}

	mgrA, _ := NewRunTokenManager(vault, 10*time.Minute)
	mgrB, _ := NewRunTokenManager(vault, 10*time.Minute)
	// Simulate node B clock lagging 5 seconds behind node A.
	baseNow := time.Now().UTC()
	mgrA.SetClock(func() time.Time { return baseNow })
	mgrB.SetClock(func() time.Time { return baseNow.Add(-5 * time.Second) })

	mgrA.SetControlBus(busA)
	mgrB.SetControlBus(busB)
	defer mgrA.SetControlBus(nil)
	defer mgrB.SetControlBus(nil)

	userID := "ha-user-" + uuid.NewString()[:8]
	otherUser := "ha-other-" + uuid.NewString()[:8]
	tokUser, err := mgrA.Issue(RunTokenClaims{
		RunID:       "run-1",
		OrgID:       "org-1",
		UserID:      userID,
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue user token: %v", err)
	}
	tokOther, err := mgrA.Issue(RunTokenClaims{
		RunID:       "run-2",
		OrgID:       "org-1",
		UserID:      otherUser,
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue other token: %v", err)
	}

	// Verify both valid on node B before revocation.
	if _, err := mgrB.Verify(tokUser); err != nil {
		t.Fatalf("expected tokUser valid on B before revoke, got %v", err)
	}

	// Revoke user on node A -> node B MUST reject tokUser promptly despite clock skew.
	mgrA.RevokeUser(userID)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := mgrB.Verify(tokUser); errors.Is(err, ErrRunTokenRevoked) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := mgrB.Verify(tokUser); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected node B to reject tokUser via HA EventUserRevoked, got %v", err)
	}

	// Other user remains valid.
	if _, err := mgrB.Verify(tokOther); err != nil {
		t.Fatalf("expected tokOther still valid on B, got %v", err)
	}

	// New token issued on node B for revoked user AFTER receiving revocation must succeed.
	tokReissued, err := mgrB.Issue(RunTokenClaims{
		RunID:       "run-3",
		OrgID:       "org-1",
		UserID:      userID,
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue reissued token on B: %v", err)
	}
	if _, err := mgrB.Verify(tokReissued); err != nil {
		t.Fatalf("expected newly issued token on B after revocation to verify, got %v", err)
	}

	// RevokeUserLocal must revoke locally without broadcasting to peers.
	mgrA.RevokeUserLocal(otherUser)
	if _, err := mgrA.Verify(tokOther); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected node A to reject tokOther after RevokeUserLocal, got %v", err)
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := mgrB.Verify(tokOther); err != nil {
		t.Fatalf("RevokeUserLocal must NOT broadcast to node B, got %v", err)
	}
}
