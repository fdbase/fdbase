package auth

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestAuthCache_SessionTokenSpacePerm_TTLAndInvalidation(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	svc := NewService(nil, bus,
		WithClock(clock),
		WithAuthCacheTTL(30*time.Second),
		WithAuthCacheCapacity(16),
		WithActivityFlushInterval(50*time.Millisecond),
	)
	defer func() { _ = svc.Close(context.Background()) }()

	userID := uuid.NewString()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	sessionID := uuid.NewString()
	tokenID := uuid.NewString()
	rawSession := "sess_raw_token_test_123456"
	rawAPI := APITokenPrefix + "api_raw_token_test_123456"

	user := User{
		ID:       userID,
		OrgID:    orgID,
		Username: "alice",
		Role:     RoleMember,
		Status:   StatusActive,
	}
	org := Organization{ID: orgID, Slug: "default", Name: "Default Org"}

	sessKey, ok := toTokenHashKey(sha256Bytes(rawSession))
	if !ok {
		t.Fatal("failed to build session hash key")
	}
	tokKey, ok := toTokenHashKey(sha256Bytes(rawAPI))
	if !ok {
		t.Fatal("failed to build token hash key")
	}

	svc.cache.PutSession(sessKey, Principal{
		User:       user,
		Org:        org,
		AuthMethod: AuthMethodCookie,
		SessionID:  sessionID,
	}, now.Add(24*time.Hour), now, now)

	svc.cache.PutAPIToken(tokKey, Principal{
		User:        user,
		Org:         org,
		AuthMethod:  AuthMethodBearer,
		TokenID:     tokenID,
		TokenPrefix: "fdb_api_raw_",
		Scopes:      []string{"read", "write"},
	}, nil, nil, now)

	svc.cache.PutSpacePerm(userID, orgID, "", RoleMember, spaceID, PermWrite, false, now)

	// 1. L1 cache hits work with 0 DB pool (pool == nil).
	pSess, err := svc.AuthenticateSession(context.Background(), rawSession)
	if err != nil || pSess.User.ID != userID || pSess.SessionID != sessionID {
		t.Fatalf("expected cached session hit, got (%+v, %v)", pSess, err)
	}

	pTok, err := svc.AuthenticateAPIToken(context.Background(), rawAPI)
	if err != nil || pTok.TokenID != tokenID || !pTok.HasScope("write") {
		t.Fatalf("expected cached api token hit, got (%+v, %v)", pTok, err)
	}

	perm, err := svc.EffectiveSpacePerm(context.Background(), userID, spaceID)
	if err != nil || perm != PermWrite {
		t.Fatalf("EffectiveSpacePerm cached = (%q, %v), want (%q, nil)", perm, err, PermWrite)
	}
	if ok, err := svc.CanAccessSpace(context.Background(), user, spaceID, PermWrite); err != nil || !ok {
		t.Fatalf("CanAccessSpace(write) cached = (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := svc.CanAccessSpace(context.Background(), user, spaceID, PermAdmin); err != nil || ok {
		t.Fatalf("CanAccessSpace(admin) cached = (%v, %v), want (false, nil)", ok, err)
	}

	// 2. space_grants.changed event on bus immediately invalidates space perms without dropping sessions.
	grantPayload, _ := json.Marshal(SpaceGrantsChangedPayload{SpaceID: spaceID, Action: "delete"})
	if err := bus.Publish(context.Background(), drivers.Event{
		Type:    EventTypeSpaceGrantsChanged,
		Source:  "fdbase/core/auth",
		SpaceID: spaceID,
		Data:    grantPayload,
	}); err != nil {
		t.Fatalf("publish space_grants.changed: %v", err)
	}
	if _, hit := svc.cache.GetSpacePerm(userID, spaceID, clock()); hit {
		t.Fatalf("expected space_grants.changed event to evict cached space perm")
	}
	if _, err := svc.AuthenticateSession(context.Background(), rawSession); err != nil {
		t.Fatalf("session cache should stay intact after space grant change, got err=%v", err)
	}

	// 3. auth.revoked event on bus immediately evicts user's sessions, API tokens, and space perms.
	svc.cache.PutSpacePerm(userID, orgID, "", RoleMember, spaceID, PermRead, false, clock())
	revPayload, _ := json.Marshal(AuthRevokedPayload{UserID: userID, OrgID: orgID, Reason: "test_revoke"})
	if err := bus.Publish(context.Background(), drivers.Event{
		Type:   EventTypeAuthRevoked,
		Source: "fdbase/core/auth",
		Data:   revPayload,
	}); err != nil {
		t.Fatalf("publish auth.revoked: %v", err)
	}
	if _, err := svc.AuthenticateSession(context.Background(), rawSession); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized after auth.revoked, got %v", err)
	}
	if _, err := svc.AuthenticateAPIToken(context.Background(), rawAPI); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized for api token after auth.revoked, got %v", err)
	}
	if _, hit := svc.cache.GetSpacePerm(userID, spaceID, clock()); hit {
		t.Fatalf("expected space perm evicted after auth.revoked")
	}

	// 4. TTL expiration after 30s.
	svc.cache.PutSession(sessKey, Principal{
		User:       user,
		Org:        org,
		AuthMethod: AuthMethodCookie,
		SessionID:  sessionID,
	}, clock().Add(24*time.Hour), clock(), clock())
	advance(31 * time.Second)
	if _, err := svc.AuthenticateSession(context.Background(), rawSession); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected cached session to expire after 30s TTL, got %v", err)
	}
}

func TestAuthCache_LRUCapacityBound(t *testing.T) {
	c := newAuthCache(30*time.Second, 8)
	now := time.Now().UTC()

	for i := 0; i < 32; i++ {
		uid := uuid.NewString()
		sid := uuid.NewString()
		k, _ := toTokenHashKey(sha256Bytes(sid))
		c.PutSession(k, Principal{
			User:      User{ID: uid, Status: StatusActive},
			SessionID: sid,
		}, now.Add(time.Hour), now, now)
		c.PutSpacePerm(uid, "org", "", RoleMember, sid, PermRead, false, now)
	}

	sessCount, _, permCount := c.stats()
	if sessCount != 8 {
		t.Fatalf("session cache len = %d, want capped at 8", sessCount)
	}
	if permCount != 8 {
		t.Fatalf("perm cache len = %d, want capped at 8", permCount)
	}
}

func TestActivityBatcher_AsyncCoalesceAndGracefulShutdownFlush(t *testing.T) {
	batcher := newActivityBatcher(nil, 200*time.Millisecond)

	var (
		mu             sync.Mutex
		flushedSess    = make(map[string]time.Time)
		flushedTokens  = make(map[string]time.Time)
		flushCallCount atomic.Int64
	)
	batcher.flushHook = func(_ context.Context, sessions map[string]time.Time, tokens map[string]time.Time) error {
		flushCallCount.Add(1)
		mu.Lock()
		for k, v := range sessions {
			flushedSess[k] = v
		}
		for k, v := range tokens {
			flushedTokens[k] = v
		}
		mu.Unlock()
		return nil
	}

	t1 := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	t2 := t1.Add(30 * time.Second)
	s1 := uuid.NewString()
	tok1 := uuid.NewString()

	// Multiple touches to the same session coalesce to the newest timestamp.
	batcher.TouchSession(s1, t1)
	batcher.TouchSession(s1, t2)
	batcher.TouchAPIToken(tok1, t2)

	// Graceful Close must synchronously flush all buffered entries without dropping anything.
	if err := batcher.Close(context.Background()); err != nil {
		t.Fatalf("batcher.Close: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if got := flushedSess[s1]; !got.Equal(t2) {
		t.Fatalf("flushed session timestamp = %v, want %v", got, t2)
	}
	if got := flushedTokens[tok1]; !got.Equal(t2) {
		t.Fatalf("flushed token timestamp = %v, want %v", got, t2)
	}
	if flushCallCount.Load() == 0 {
		t.Fatalf("expected at least 1 flush call on graceful shutdown")
	}
}

func BenchmarkAuthSessionAndSpacePerm(b *testing.B) {
	now := time.Now().UTC()
	svc := NewService(nil, nil,
		WithClock(func() time.Time { return now }),
		WithAuthCacheTTL(30*time.Second),
		WithAuthCacheCapacity(4096),
	)
	defer func() { _ = svc.Close(context.Background()) }()

	userID := uuid.NewString()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	sessionID := uuid.NewString()
	rawSession := "bench_session_token_value_1234567890"
	user := User{
		ID:       userID,
		OrgID:    orgID,
		Username: "benchuser",
		Role:     RoleMember,
		Status:   StatusActive,
	}
	org := Organization{ID: orgID, Slug: "default", Name: "Bench Org"}

	sessKey, _ := toTokenHashKey(sha256Bytes(rawSession))
	svc.cache.PutSession(sessKey, Principal{
		User:       user,
		Org:        org,
		AuthMethod: AuthMethodCookie,
		SessionID:  sessionID,
	}, now.Add(24*time.Hour), now, now)
	svc.cache.PutSpacePerm(userID, orgID, "", RoleMember, spaceID, PermWrite, false, now)

	ctx := context.Background()
	b.Run("AuthenticateSession_L1Hit", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				if _, err := svc.AuthenticateSession(ctx, rawSession); err != nil {
					b.Fatal(err)
				}
			}
		})
	})

	b.Run("EffectiveSpacePerm_L1Hit", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				if perm, err := svc.EffectiveSpacePerm(ctx, userID, spaceID); err != nil || perm != PermWrite {
					b.Fatalf("unexpected perm=%q err=%v", perm, err)
				}
			}
		})
	})

	b.Run("CanAccessSpace_L1Hit", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				if ok, err := svc.CanAccessSpace(ctx, user, spaceID, PermWrite); err != nil || !ok {
					b.Fatalf("unexpected ok=%v err=%v", ok, err)
				}
			}
		})
	})
}
