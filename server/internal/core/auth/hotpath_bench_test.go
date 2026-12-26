package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestHotPathOptimizations_AuthParity(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	// 1. authCache LRU promotion & activity-touch upgrade paths at full capacity.
	c := newAuthCache(30*time.Second, 2)
	k1 := sha256HashKey("sess-1")
	k2 := sha256HashKey(strings.Repeat("long-sess-2-", 15)) // >128 bytes
	p1 := Principal{SessionID: "s1", User: User{ID: "u1", OrgID: "o1", Role: RoleMember, Status: StatusActive}}
	p2 := Principal{SessionID: "s2", User: User{ID: "u2", OrgID: "o1", Role: RoleMember, Status: StatusActive}}
	c.PutSession(k1, p1, now.Add(time.Hour), now, now)
	c.PutSession(k2, p2, now.Add(time.Hour), now, now)
	// Hit k1 (at back of full LRU) -> triggers write-lock promote; also trigger touch after activityTouchInterval.
	gotP1, sid, touched, ok := c.GetSession(k1, now.Add(5*time.Second))
	if !ok || sid != "s1" || gotP1.User.ID != "u1" || touched {
		t.Fatalf("unexpected promote hit: ok=%v sid=%q touched=%v", ok, sid, touched)
	}
	c.PutSession(k1, p1, now.Add(time.Hour), now.Add(-2*activityTouchInterval), now)
	if _, _, touched, ok = c.GetSession(k1, now); !ok || !touched {
		t.Fatalf("expected touch=true, ok=true; got touched=%v ok=%v", touched, ok)
	}

	// API token cache at capacity + touch + expiry.
	tk1 := sha256HashKey("fdb_t1")
	tk2 := sha256HashKey("fdb_t2")
	tp1 := Principal{TokenID: "t1", User: User{ID: "u1", Status: StatusActive}, AuthMethod: AuthMethodBearer}
	tp2 := Principal{TokenID: "t2", User: User{ID: "u2", Status: StatusActive}, AuthMethod: AuthMethodBearer}
	c.PutAPIToken(tk1, tp1, nil, &now, now)
	c.PutAPIToken(tk2, tp2, nil, &now, now)
	if _, tid, _, ok := c.GetAPIToken(tk1, now.Add(2*time.Second)); !ok || tid != "t1" {
		t.Fatalf("expected promoted api token hit, got ok=%v tid=%q", ok, tid)
	}
	if _, _, _, ok := c.GetAPIToken(tk1, now.Add(31*time.Second)); ok {
		t.Fatalf("expected expired api token miss")
	}

	// Space perm cache at capacity (GetSpacePerm & GetSpacePermForUser promote + expiry).
	dept := "dept-1"
	u1 := User{ID: "u1", OrgID: "o1", Role: RoleMember, DepartmentID: &dept}
	c.PutSpacePerm("u1", "o1", "dept-1", RoleMember, "sp1", PermWrite, false, now)
	c.PutSpacePerm("u2", "o1", "dept-1", RoleMember, "sp2", PermRead, false, now)
	if perm, ok := c.GetSpacePerm("u1", "sp1", now.Add(time.Second)); !ok || perm != PermWrite {
		t.Fatalf("expected promoted space perm hit, got (%q, %v)", perm, ok)
	}
	if perm, ok := c.GetSpacePermForUser(u1, "sp1", now.Add(2*time.Second)); !ok || perm != PermWrite {
		t.Fatalf("expected GetSpacePermForUser hit, got (%q, %v)", perm, ok)
	}
	c.PutSpacePerm("u2", "o1", "dept-1", RoleMember, "sp2", PermRead, false, now)
	if perm, ok := c.GetSpacePermForUser(u1, "sp1", now.Add(3*time.Second)); !ok || perm != PermWrite {
		t.Fatalf("expected promoted GetSpacePermForUser hit, got (%q, %v)", perm, ok)
	}
	if _, ok := c.GetSpacePermForUser(u1, "sp1", now.Add(31*time.Second)); ok {
		t.Fatalf("expected expired GetSpacePermForUser miss")
	}

	// 2. LoginRateLimiter sorted & unsorted clock pruning paths.
	curTime := now
	rl := NewLoginRateLimiter(RateLimitConfig{
		IPMaxAttempts: 3,
		IPWindow:      time.Minute,
		Now:           func() time.Time { return curTime },
	})
	for i := 0; i < 3; i++ {
		if ok, _ := rl.Allow("198.51.100.10", ""); !ok {
			t.Fatalf("attempt %d should be allowed", i)
		}
		curTime = curTime.Add(10 * time.Second)
	}
	if ok, retry := rl.Allow("198.51.100.10", ""); ok || retry <= 0 {
		t.Fatalf("4th attempt should be rate limited, got ok=%v retry=%v", ok, retry)
	}
	// Advance past first hit only (partial sorted prune).
	curTime = now.Add(65 * time.Second)
	if ok, _ := rl.Allow("198.51.100.10", ""); !ok {
		t.Fatalf("expected partial prune allow")
	}
	// Step clock backward to trigger unsorted fallback path, then advance past all.
	curTime = now.Add(50 * time.Second)
	_, _ = rl.Allow("198.51.100.10", "")
	curTime = now.Add(5 * time.Minute)
	if ok, _ := rl.Allow("198.51.100.10", ""); !ok {
		t.Fatalf("expected full prune allow")
	}

	// 3. TrustedClientIP edge cases (IPv6 zone, wildcard, X-Real-IP, malformed XFF, untrusted).
	reqZone := httptest.NewRequest(http.MethodGet, "/", nil)
	reqZone.RemoteAddr = "[fe80::1%eth0]:12345"
	if got := TrustedClientIP(reqZone, nil); got != "fe80::1" {
		t.Fatalf("IPv6 zone parse = %q, want fe80::1", got)
	}
	reqWild := httptest.NewRequest(http.MethodGet, "/", nil)
	reqWild.RemoteAddr = "192.0.2.5:443"
	reqWild.Header.Set("X-Real-IP", "203.0.113.9")
	if got := TrustedClientIP(reqWild, []string{"*"}); got != "203.0.113.9" {
		t.Fatalf("wildcard X-Real-IP = %q, want 203.0.113.9", got)
	}
	reqAllTrusted := httptest.NewRequest(http.MethodGet, "/", nil)
	reqAllTrusted.RemoteAddr = "10.0.0.1:443"
	reqAllTrusted.Header.Add("X-Forwarded-For", "10.0.0.2, 10.0.0.3")
	if got := TrustedClientIP(reqAllTrusted, []string{"10.0.0.0/8"}); got != "10.0.0.2" {
		t.Fatalf("all-trusted XFF = %q, want 10.0.0.2", got)
	}
	reqBadXFF := httptest.NewRequest(http.MethodGet, "/", nil)
	reqBadXFF.RemoteAddr = "10.0.0.1:443"
	reqBadXFF.Header.Add("X-Forwarded-For", "not-an-ip, 10.0.0.2")
	if got := TrustedClientIP(reqBadXFF, []string{"10.0.0.0/8"}); got != "10.0.0.2" {
		t.Fatalf("non-ip XFF = %q, want 10.0.0.2 (non-IP tokens must be skipped)", got)
	}

	// 4. checkBearerTokenScope lowercase method & :read suffix.
	reqLower := httptest.NewRequest("get", "/api/v1/spaces", nil)
	if !checkBearerTokenScope(Principal{AuthMethod: AuthMethodBearer, Scopes: []string{"spaces:read"}}, reqLower) {
		t.Fatalf("expected :read scope to allow lowercase get")
	}
	if !IsStateChangingMethod("post") || IsStateChangingMethod("get") {
		t.Fatalf("unexpected IsStateChangingMethod lowercase result")
	}
}

func BenchmarkTrustedClientIP(b *testing.B) {
	trusted := []string{"127.0.0.1", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"}
	req := httptest.NewRequest(http.MethodPost, "https://app.example.com/api/v1/spaces", nil)
	req.RemoteAddr = "10.0.1.5:43210"
	req.Header.Add("X-Forwarded-For", "198.51.100.7, 203.0.113.42, 10.0.0.2, 127.0.0.1")

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if ip := TrustedClientIP(req, trusted); ip != "203.0.113.42" {
			b.Fatalf("unexpected ip %q", ip)
		}
	}
}

func BenchmarkLoginRateLimiterAllow(b *testing.B) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	rl := NewLoginRateLimiter(RateLimitConfig{
		IPMaxAttempts: 1_000_000_000,
		Now:           func() time.Time { return now },
	})

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ok, _ := rl.Allow("203.0.113.42:54321", "alice@example.com")
		if !ok {
			b.Fatal("expected allow")
		}
	}
}

func BenchmarkCheckBearerTokenScope(b *testing.B) {
	p := Principal{
		AuthMethod:  AuthMethodBearer,
		TokenPrefix: DesktopTokenPrefix + "abc",
		Scopes:      []string{"desktop", "read", "write", "compute_node"},
	}
	reqGet := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/123", nil)
	reqPost := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/123/files", nil)

	b.Run("GET_Read", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if !checkBearerTokenScope(p, reqGet) {
				b.Fatal("expected allowed")
			}
		}
	})
	b.Run("POST_Write", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if !checkBearerTokenScope(p, reqPost) {
				b.Fatal("expected allowed")
			}
		}
	})
}

func BenchmarkRequireAuthMiddleware(b *testing.B) {
	now := time.Now().UTC()
	svc := NewService(nil, nil,
		WithClock(func() time.Time { return now }),
		WithAuthCacheTTL(30*time.Second),
		WithAuthCacheCapacity(4096),
	)
	defer func() { _ = svc.Close(context.Background()) }()

	userID := uuid.NewString()
	orgID := uuid.NewString()
	rawSession := "bench_sess_tok_0123456789abcdef"
	rawAPI := APITokenPrefix + "bench_api_tok_0123456789abcdef"

	user := User{ID: userID, OrgID: orgID, Username: "bench", Role: RoleAdmin, Status: StatusActive}
	org := Organization{ID: orgID, Slug: "default", Name: "Default"}

	sessKey, _ := toTokenHashKey(sha256Bytes(rawSession))
	svc.cache.PutSession(sessKey, Principal{
		User: user, Org: org, AuthMethod: AuthMethodCookie, SessionID: uuid.NewString(),
	}, now.Add(time.Hour), now, now)

	tokKey, _ := toTokenHashKey(sha256Bytes(rawAPI))
	svc.cache.PutAPIToken(tokKey, Principal{
		User: user, Org: org, AuthMethod: AuthMethodBearer, TokenID: uuid.NewString(),
		TokenPrefix: "fdb_bench_ap", Scopes: []string{"read", "write"},
	}, nil, nil, now)

	trusted := []string{"127.0.0.1", "10.0.0.0/8"}
	mw := RequireAuth(svc, "https://app.example.com", trusted...)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	b.Run("CookiePOST_CSRF_Parallel", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			req := httptest.NewRequest(http.MethodPost, "https://app.example.com/api/v1/spaces", nil)
			req.RemoteAddr = "10.0.0.1:1234"
			req.Header.Set("X-Forwarded-Proto", "https")
			req.Header.Set("Origin", "https://app.example.com")
			req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: rawSession})
			for pb.Next() {
				rec := httptest.NewRecorder()
				mw.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					b.Fatalf("status=%d", rec.Code)
				}
			}
		})
	})

	b.Run("BearerGET_Parallel", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			req := httptest.NewRequest(http.MethodGet, "https://app.example.com/api/v1/spaces", nil)
			req.Header.Set("Authorization", "Bearer "+rawAPI)
			for pb.Next() {
				rec := httptest.NewRecorder()
				mw.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					b.Fatalf("status=%d", rec.Code)
				}
			}
		})
	})
}
