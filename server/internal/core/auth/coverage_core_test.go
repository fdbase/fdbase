package auth

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	fdcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func TestTypes_HelpersAndPrincipal(t *testing.T) {
	// RateLimitError
	var nilErr *RateLimitError
	if got := nilErr.Error(); got != ErrRateLimited.Error() {
		t.Fatalf("nil RateLimitError.Error() = %q, want %q", got, ErrRateLimited.Error())
	}
	emptyErr := &RateLimitError{RetryAfter: 5 * time.Second}
	if got := emptyErr.Error(); got != ErrRateLimited.Error() {
		t.Fatalf("empty RateLimitError.Error() = %q, want %q", got, ErrRateLimited.Error())
	}
	customErr := &RateLimitError{RetryAfter: 5 * time.Second, Message: "slow down"}
	if got := customErr.Error(); got != "slow down" || !errors.Is(customErr, ErrRateLimited) {
		t.Fatalf("custom RateLimitError = %q unwrap=%v", got, customErr.Unwrap())
	}

	// ValidRole & ValidSubjectType
	for _, r := range []string{RoleOwner, RoleAdmin, RoleFDE, RoleMember} {
		if !ValidRole(r) {
			t.Fatalf("ValidRole(%q) = false", r)
		}
	}
	if ValidRole("superadmin") || ValidRole("") {
		t.Fatalf("invalid role should return false")
	}
	for _, st := range []string{SubjectOrg, SubjectDepartment, SubjectUser} {
		if !ValidSubjectType(st) {
			t.Fatalf("ValidSubjectType(%q) = false", st)
		}
	}
	if ValidSubjectType("group") || ValidSubjectType("") {
		t.Fatalf("invalid subject type should return false")
	}

	// Default scopes catalogs
	patScopes := DefaultAPITokenScopes()
	if len(patScopes) < 5 {
		t.Fatalf("expected >= 5 PAT scopes, got %d", len(patScopes))
	}
	dtScopes := DefaultDesktopTokenScopes()
	if len(dtScopes) != 4 || dtScopes[0] != "desktop" {
		t.Fatalf("unexpected desktop scopes: %v", dtScopes)
	}

	// Principal.IsDesktopToken & HasScope
	desktopP := Principal{
		AuthMethod:  AuthMethodBearer,
		TokenPrefix: DesktopTokenPrefix + "abc12",
		Scopes:      []string{"desktop", "read"},
	}
	if !desktopP.IsDesktopToken() {
		t.Fatalf("expected IsDesktopToken == true")
	}
	if !desktopP.HasScope("desktop") || !desktopP.HasScope(" read ") || desktopP.HasScope("write") {
		t.Fatalf("unexpected HasScope results for desktop principal")
	}
	patP := Principal{
		AuthMethod:  AuthMethodBearer,
		TokenPrefix: APITokenPrefix + "xyz99",
		Scopes:      []string{"*"},
	}
	if patP.IsDesktopToken() {
		t.Fatalf("regular PAT should not be IsDesktopToken")
	}
	if !patP.HasScope("anything") {
		t.Fatalf("wildcard PAT should match any scope")
	}
	cookieP := Principal{AuthMethod: AuthMethodCookie}
	if cookieP.IsDesktopToken() || !cookieP.HasScope("write") {
		t.Fatalf("cookie principal should not be desktop token and should always satisfy HasScope")
	}
}

func TestAuthCache_InvalidationAndEdgeCases(t *testing.T) {
	if _, ok := toTokenHashKey([]byte("too-short")); ok {
		t.Fatalf("expected toTokenHashKey to reject non-32-byte slices")
	}

	// Nil cache methods are safe no-ops.
	var nilCache *authCache
	nilCache.InvalidateUser("u1")
	nilCache.InvalidateSpace("s1")
	nilCache.InvalidateSessionHash(tokenHashKey{})
	nilCache.InvalidateSessionID("sid")
	nilCache.InvalidateAPITokenID("tid")
	nilCache.InvalidateAll()
	if s, tok, p := nilCache.stats(); s != 0 || tok != 0 || p != 0 {
		t.Fatalf("nil cache stats = (%d,%d,%d)", s, tok, p)
	}

	// Disabled cache (ttl <= 0) never stores entries; capacity <= 0 defaults to DefaultAuthCacheCapacity.
	disabled := newAuthCache(0, 0)
	if disabled.capacity != DefaultAuthCacheCapacity || disabled.enabled() {
		t.Fatalf("unexpected disabled cache: cap=%d enabled=%v", disabled.capacity, disabled.enabled())
	}
	now := time.Date(2026, 4, 3, 12, 0, 0, 0, time.UTC)
	k1, _ := toTokenHashKey(sha256Bytes("tok1"))
	disabled.PutSession(k1, Principal{SessionID: "s1", User: User{ID: "u1", Status: StatusActive}}, now.Add(time.Hour), now, now)
	if _, _, _, ok := disabled.GetSession(k1, now); ok {
		t.Fatalf("disabled cache should not return session")
	}
	disabled.PutAPIToken(k1, Principal{TokenID: "t1", User: User{ID: "u1", Status: StatusActive}}, nil, nil, now)
	if _, _, _, ok := disabled.GetAPIToken(k1, now); ok {
		t.Fatalf("disabled cache should not return api token")
	}
	disabled.PutSpacePerm("u1", "o1", "", RoleMember, "sp1", PermRead, false, now)
	if _, ok := disabled.GetSpacePerm("u1", "sp1", now); ok {
		t.Fatalf("disabled cache should not return space perm")
	}
	if _, ok := disabled.GetSpacePermForUser(User{ID: "u1", OrgID: "o1", Role: RoleMember}, "sp1", now); ok {
		t.Fatalf("disabled cache should not return space perm for user")
	}

	// Active cache: test clonePrincipal deep copies, InvalidateSessionID, InvalidateAPITokenID,
	// GetSpacePerm/GetSpacePermForUser mismatch & expiry, and InvalidateAll.
	c := newAuthCache(30*time.Second, 16)
	dept := "dept-1"
	budget := int64(5000)
	orig := Principal{
		SessionID: "sess-1",
		TokenID:   "tok-1",
		Scopes:    []string{"read"},
		User: User{
			ID:                 "user-1",
			OrgID:              "org-1",
			DepartmentID:       &dept,
			Role:               RoleMember,
			Status:             StatusActive,
			MonthlyBudgetCents: &budget,
		},
		Org: Organization{
			ID:       "org-1",
			Settings: json.RawMessage(`{"k":"v"}`),
		},
	}

	kSess1, _ := toTokenHashKey(sha256Bytes("sess-tok-1"))
	kSess2, _ := toTokenHashKey(sha256Bytes("sess-tok-2"))
	kTok1, _ := toTokenHashKey(sha256Bytes("api-tok-1"))
	kTok2, _ := toTokenHashKey(sha256Bytes("api-tok-2"))

	c.PutSession(kSess1, orig, now.Add(time.Hour), now, now)
	p2 := orig
	p2.SessionID = "sess-2"
	c.PutSession(kSess2, p2, now.Add(time.Hour), now, now)

	// Verify FreezePrincipal on PutSession isolates cached entry from caller mutations,
	// and FrozenPrincipal.Clone() yields an isolated mutable copy while GetSession is zero-alloc read-only.
	inputCopy := clonePrincipal(orig)
	c.PutSession(kSess1, inputCopy, now.Add(time.Hour), now, now)
	inputCopy.Scopes[0] = "mutated-input"
	*inputCopy.User.DepartmentID = "mutated-input-dept"
	*inputCopy.User.MonthlyBudgetCents = 111
	inputCopy.Org.Settings[0] = 'Z'

	gotFrozen, _, _, ok := c.GetSessionFrozen(kSess1, now)
	if !ok {
		t.Fatalf("expected cache hit for kSess1")
	}
	clonedP := gotFrozen.Clone()
	clonedP.Scopes[0] = "mutated"
	*clonedP.User.DepartmentID = "mutated-dept"
	*clonedP.User.MonthlyBudgetCents = 999
	clonedP.Org.Settings[0] = 'X'

	gotAgain, _, _, ok := c.GetSession(kSess1, now)
	if !ok || gotAgain.Scopes[0] != "read" || *gotAgain.User.DepartmentID != "dept-1" || *gotAgain.User.MonthlyBudgetCents != 5000 || gotAgain.Org.Settings[0] != '{' {
		t.Fatalf("FrozenPrincipal did not isolate cached entry: %+v", gotAgain)
	}

	// InvalidateSessionID evicts only sess-1.
	c.InvalidateSessionID("")
	c.InvalidateSessionID("sess-1")
	if _, _, _, ok := c.GetSession(kSess1, now); ok {
		t.Fatalf("sess-1 should have been invalidated")
	}
	if _, _, _, ok := c.GetSession(kSess2, now); !ok {
		t.Fatalf("sess-2 should still be cached")
	}

	// API tokens + InvalidateAPITokenID.
	c.PutAPIToken(kTok1, orig, nil, nil, now)
	pTok2 := orig
	pTok2.TokenID = "tok-2"
	c.PutAPIToken(kTok2, pTok2, nil, nil, now)
	c.InvalidateAPITokenID("")
	c.InvalidateAPITokenID("tok-1")
	if _, _, _, ok := c.GetAPIToken(kTok1, now); ok {
		t.Fatalf("tok-1 should have been invalidated")
	}
	if _, _, _, ok := c.GetAPIToken(kTok2, now); !ok {
		t.Fatalf("tok-2 should still be cached")
	}

	// Space perm cache: GetSpacePerm, GetSpacePermForUser role/dept mismatch, TTL expiry.
	c.PutSpacePerm("user-1", "org-1", "dept-1", RoleMember, "space-1", PermWrite, false, now)
	if perm, ok := c.GetSpacePerm("user-1", "space-1", now); !ok || perm != PermWrite {
		t.Fatalf("GetSpacePerm = (%q, %v), want (write, true)", perm, ok)
	}
	// Mismatched role misses GetSpacePermForUser.
	if _, ok := c.GetSpacePermForUser(User{ID: "user-1", OrgID: "org-1", DepartmentID: &dept, Role: RoleAdmin}, "space-1", now); ok {
		t.Fatalf("expected role mismatch to miss GetSpacePermForUser")
	}
	// Matching snapshot hits.
	if perm, ok := c.GetSpacePermForUser(User{ID: "user-1", OrgID: "org-1", DepartmentID: &dept, Role: RoleMember}, "space-1", now); !ok || perm != PermWrite {
		t.Fatalf("GetSpacePermForUser matching = (%q, %v), want (write, true)", perm, ok)
	}
	// TTL expiration removes entry.
	if _, ok := c.GetSpacePerm("user-1", "space-1", now.Add(31*time.Second)); ok {
		t.Fatalf("expected expired space perm to miss")
	}

	// Re-populate and verify InvalidateAll clears everything.
	c.PutSpacePerm("user-1", "org-1", "dept-1", RoleMember, "space-1", PermRead, true, now)
	c.InvalidateUser("")
	c.InvalidateSpace("")
	c.InvalidateAll()
	if s, tok, p := c.stats(); s != 0 || tok != 0 || p != 0 {
		t.Fatalf("stats after InvalidateAll = (%d,%d,%d), want (0,0,0)", s, tok, p)
	}
}

func TestActivityBatcher_LoopWakeRequeueAndClose(t *testing.T) {
	// Nil batcher is safe.
	var nilBatcher *activityBatcher
	nilBatcher.TouchSession("s1", time.Now())
	nilBatcher.TouchAPIToken("t1", time.Now())
	if err := nilBatcher.Flush(context.Background()); err != nil {
		t.Fatalf("nil Flush err = %v", err)
	}
	if err := nilBatcher.Close(context.Background()); err != nil {
		t.Fatalf("nil Close err = %v", err)
	}

	// Default interval applied when <= 0.
	defB := newActivityBatcher(nil, 0)
	if defB.flushInterval != DefaultActivityFlushInterval {
		t.Fatalf("default flushInterval = %v, want %v", defB.flushInterval, DefaultActivityFlushInterval)
	}

	// Test periodic flush, requeue on error, coalescing, idle exit, and Close(nil).
	var (
		mu             sync.Mutex
		flushedSess    = make(map[string]time.Time)
		flushedTok     = make(map[string]time.Time)
		failFirstFlush atomic.Bool
		flushCalls     atomic.Int32
	)
	failFirstFlush.Store(true)

	b := newActivityBatcher(nil, 20*time.Millisecond)
	b.flushHook = func(_ context.Context, sessions map[string]time.Time, tokens map[string]time.Time) error {
		flushCalls.Add(1)
		if failFirstFlush.Swap(false) {
			return errors.New("simulated transient pg error")
		}
		mu.Lock()
		for k, v := range sessions {
			flushedSess[k] = v
		}
		for k, v := range tokens {
			flushedTok[k] = v
		}
		mu.Unlock()
		return nil
	}

	t1 := time.Date(2026, 4, 3, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Minute)
	b.TouchSession("", t1) // empty ignored
	b.TouchAPIToken("", t1)
	b.TouchSession("s1", t1)
	b.TouchSession("s1", t2) // newer wins
	b.TouchAPIToken("tok1", t1)
	if b.pendingCount() != 2 {
		t.Fatalf("pendingCount = %d, want 2", b.pendingCount())
	}

	// Manual Flush fails first -> requeues entries.
	if err := b.Flush(context.Background()); err == nil {
		t.Fatalf("expected first Flush to fail")
	}
	if b.pendingCount() != 2 {
		t.Fatalf("pendingCount after requeue = %d, want 2", b.pendingCount())
	}

	// Wait for background ticker loop to flush requeued entries and then idle-exit after 2 idle ticks.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		done := len(flushedSess) == 1 && len(flushedTok) == 1
		mu.Unlock()
		if done {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if !flushedSess["s1"].Equal(t2) || !flushedTok["tok1"].Equal(t1) {
		t.Fatalf("unexpected flushed maps: sess=%v tok=%v", flushedSess, flushedTok)
	}
	mu.Unlock()

	// Wait enough for idleTicks >= 2 worker auto-exit.
	time.Sleep(80 * time.Millisecond)

	// Trigger wakeCh path by pushing >= defaultActivityBatchThreshold entries.
	for i := 0; i < defaultActivityBatchThreshold; i++ {
		b.TouchSession("wake-s-"+uuid.NewString(), t2)
	}
	// Close with nil context must synchronously flush any remaining items and be idempotent.
	if err := b.Close(nil); err != nil {
		t.Fatalf("Close(nil) err = %v", err)
	}
	if err := b.Close(context.Background()); err != nil {
		t.Fatalf("second Close err = %v", err)
	}
	// Touch after Close is ignored.
	b.TouchSession("after-close", t2)
	b.TouchAPIToken("after-close", t2)
	if b.pendingCount() != 0 {
		t.Fatalf("expected 0 pending after close, got %d", b.pendingCount())
	}
}

func TestRateLimiter_AllowIPResetGCAndTrustedProxyEdgeCases(t *testing.T) {
	now := time.Date(2026, 4, 3, 14, 0, 0, 0, time.UTC)
	rl := NewLoginRateLimiter(RateLimitConfig{
		IPMaxAttempts:      2,
		IPWindow:           time.Minute,
		AccountMaxFailures: 2,
		AccountWindow:      2 * time.Minute,
		AccountBaseBackoff: 10 * time.Second,
		Now:                func() time.Time { return now },
	})

	// AllowIP consumes IP window without account.
	if ok, _ := rl.AllowIP("203.0.113.10:12345"); !ok {
		t.Fatalf("AllowIP #1 should pass")
	}
	if ok, _ := rl.AllowIP("203.0.113.10:54321"); !ok {
		t.Fatalf("AllowIP #2 should pass")
	}
	if ok, retry := rl.AllowIP("203.0.113.10"); ok || retry <= 0 {
		t.Fatalf("AllowIP #3 should be rate-limited, got ok=%v retry=%v", ok, retry)
	}

	// Record failures and trigger GC after advancing clock past window + 1m.
	rl.RecordFailure("alice")
	rl.RecordFailure("alice")
	rl.RecordFailure("") // no-op
	rl.RecordSuccess("") // no-op

	// Advance clock by 5 minutes so maybeGCLocked cleans up both expired IP and expired account buckets.
	now = now.Add(5 * time.Minute)
	if ok, _ := rl.Allow("203.0.113.99", "bob"); !ok {
		t.Fatalf("Allow after GC should pass")
	}
	rl.mu.Lock()
	_, staleIPExists := rl.ips["203.0.113.10"]
	_, staleAcctExists := rl.accounts["alice"]
	rl.mu.Unlock()
	if staleIPExists || staleAcctExists {
		t.Fatalf("expected GC to evict stale IP/account, got ip=%v acct=%v", staleIPExists, staleAcctExists)
	}

	// Reset clears all maps; nil receiver is safe.
	rl.Reset()
	var nilRL *LoginRateLimiter
	nilRL.Reset()
	nilRL.RecordFailure("x")
	nilRL.RecordSuccess("x")

	// normalizeRateLimitIP edge cases: IPv6 with zone, invalid literal, empty.
	if got := normalizeRateLimitIP("fe80::1%en0"); got != "fe80::1" {
		t.Fatalf("normalizeRateLimitIP IPv6 zone = %q, want fe80::1", got)
	}
	if got := normalizeRateLimitIP("not-an-ip"); got != "not-an-ip" {
		t.Fatalf("normalizeRateLimitIP raw = %q, want not-an-ip", got)
	}
	if got := normalizeRateLimitIP("   "); got != "" {
		t.Fatalf("normalizeRateLimitIP empty = %q, want empty", got)
	}

	// IsTrustedProxyRequest & TrustedClientIP edge cases.
	if IsTrustedProxyRequest(nil, []string{"*"}) {
		t.Fatalf("nil request must not be trusted proxy")
	}
	if got := TrustedClientIP(nil, []string{"*"}); got != "" {
		t.Fatalf("TrustedClientIP(nil) = %q, want empty", got)
	}
	badPeerReq := httptest.NewRequest(http.MethodGet, "/", nil)
	badPeerReq.RemoteAddr = "invalid-peer"
	if IsTrustedProxyRequest(badPeerReq, []string{"10.0.0.0/8"}) {
		t.Fatalf("unparseable peer should not be trusted")
	}

	// Wildcard trusted proxy with X-Real-IP fallback (no XFF).
	xriReq := httptest.NewRequest(http.MethodGet, "/", nil)
	xriReq.RemoteAddr = "10.0.0.1:4000"
	xriReq.Header.Set("X-Real-IP", "198.51.100.55")
	if got := TrustedClientIP(xriReq, []string{" ", "*"}); got != "198.51.100.55" {
		t.Fatalf("TrustedClientIP X-Real-IP = %q, want 198.51.100.55", got)
	}

	// Exact IP proxy + all-trusted XFF falls back to lastValid; empty XFF falls back to peerIP.
	allTrustedReq := httptest.NewRequest(http.MethodGet, "/", nil)
	allTrustedReq.RemoteAddr = "10.0.0.5:4000"
	allTrustedReq.Header.Add("X-Forwarded-For", "  ")
	allTrustedReq.Header.Add("X-Forwarded-For", "10.0.0.1, 10.0.0.2")
	if got := TrustedClientIP(allTrustedReq, []string{"", "10.0.0.5", "10.0.0.1", "10.0.0.2"}); got != "10.0.0.1" {
		t.Fatalf("TrustedClientIP all-trusted = %q, want 10.0.0.1", got)
	}
	noHdrReq := httptest.NewRequest(http.MethodGet, "/", nil)
	noHdrReq.RemoteAddr = "10.0.0.5:4000"
	if got := TrustedClientIP(noHdrReq, []string{"10.0.0.5"}); got != "10.0.0.5" {
		t.Fatalf("TrustedClientIP no headers = %q, want 10.0.0.5", got)
	}
	nonIPXFFReq := httptest.NewRequest(http.MethodGet, "/", nil)
	nonIPXFFReq.RemoteAddr = "10.0.0.5:4000"
	nonIPXFFReq.Header.Set("X-Forwarded-For", "garbage-host")
	if got := TrustedClientIP(nonIPXFFReq, []string{"10.0.0.5"}); got != "10.0.0.5" {
		t.Fatalf("TrustedClientIP non-IP XFF = %q, want 10.0.0.5 (non-IP tokens must be skipped)", got)
	}
}

func TestMiddleware_ScopesOptionalAuthAndMustChangePassword(t *testing.T) {
	// PrincipalFromContext(nil)
	if _, ok := PrincipalFromContext(nil); ok {
		t.Fatalf("PrincipalFromContext(nil) should be false")
	}

	// SetSessionCookie clamps negative MaxAge to 0.
	rec := httptest.NewRecorder()
	reqTLS := httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil)
	reqTLS.TLS = &tls.ConnectionState{}
	SetSessionCookie(rec, reqTLS, "tok", time.Now().Add(-time.Hour))
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 || cookies[0].MaxAge != 0 || !cookies[0].Secure {
		t.Fatalf("unexpected cookie: %+v", cookies)
	}

	// IsRequestSecure edge cases.
	if IsRequestSecure(nil) {
		t.Fatalf("IsRequestSecure(nil) = true")
	}
	reqProxyHTTP := httptest.NewRequest(http.MethodGet, "http://app.example.com/", nil)
	reqProxyHTTP.RemoteAddr = "10.0.0.2:1234"
	reqProxyHTTP.Header.Set("X-Forwarded-Proto", "http")
	if IsRequestSecure(reqProxyHTTP, "10.0.0.0/8") {
		t.Fatalf("X-Forwarded-Proto: http should not be secure")
	}
	reqProxyHTTPS := httptest.NewRequest(http.MethodGet, "http://app.example.com/", nil)
	reqProxyHTTPS.RemoteAddr = "10.0.0.2:1234"
	reqProxyHTTPS.Header.Set("X-Forwarded-Proto", "https, http")
	if !IsRequestSecure(reqProxyHTTPS, "10.0.0.0/8") {
		t.Fatalf("trusted X-Forwarded-Proto: https should be secure")
	}

	// VerifySameOriginCSRF + normalizeOriginHost IPv6 & default ports.
	if err := VerifySameOriginCSRF(nil, ""); err != nil {
		t.Fatalf("VerifySameOriginCSRF(nil) err = %v", err)
	}
	if got := normalizeOriginHost("https", "[::1]:8443"); got != "[::1]:8443" {
		t.Fatalf("normalizeOriginHost IPv6 = %q", got)
	}
	if got := normalizeOriginHost("http", "example.com:80"); got != "example.com" {
		t.Fatalf("normalizeOriginHost :80 = %q", got)
	}

	// IsMustChangePasswordAllowedPath
	for _, p := range []string{"/api/v1/auth/me", "/api/v1/auth/password", "/api/v1/auth/logout", "/api/v1/capabilities", "/api/v1/setup/status"} {
		if !IsMustChangePasswordAllowedPath(p) {
			t.Fatalf("expected %s to be allowed", p)
		}
	}
	if IsMustChangePasswordAllowedPath("/api/v1/spaces") {
		t.Fatalf("/api/v1/spaces must not be in must_change_password allowlist")
	}

	// ExtractBearerToken edge cases.
	if _, ok := ExtractBearerToken(nil); ok {
		t.Fatalf("ExtractBearerToken(nil) should be false")
	}
	rEmptyBearer := httptest.NewRequest(http.MethodGet, "/", nil)
	rEmptyBearer.Header.Set("Authorization", "Bearer    ")
	if _, ok := ExtractBearerToken(rEmptyBearer); ok {
		t.Fatalf("blank bearer token should be rejected")
	}

	// checkBearerTokenScope comprehensive matrix.
	checkScope := func(p Principal, method, path string) bool {
		return checkBearerTokenScope(p, httptest.NewRequest(method, path, nil))
	}
	readOnlyPAT := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: []string{"read"}}
	customReadPAT := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: []string{"spaces:read"}}
	mcpOnlyPAT := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: []string{"mcp"}}
	writePAT := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: []string{"write"}}
	wildcardPAT := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: []string{"*"}}
	desktopTok := Principal{AuthMethod: AuthMethodBearer, TokenPrefix: DesktopTokenPrefix + "123", Scopes: []string{"desktop"}}

	if !checkScope(Principal{AuthMethod: AuthMethodCookie}, http.MethodPost, "/api/v1/anything") {
		t.Fatalf("cookie auth should always pass checkBearerTokenScope")
	}
	if !checkScope(mcpOnlyPAT, http.MethodGet, "/api/v1/auth/me") || !checkScope(mcpOnlyPAT, http.MethodDelete, "/api/v1/auth/tokens/current") {
		t.Fatalf("self-inspect and self-revoke must be allowed for any bearer token")
	}
	if checkScope(wildcardPAT, http.MethodPost, "/api/v1/auth/web-ticket") {
		t.Fatalf("wildcard PAT must NOT be allowed to mint /web-ticket")
	}
	if !checkScope(desktopTok, http.MethodPost, "/api/v1/auth/web-ticket") {
		t.Fatalf("scoped fdb_dt_ desktop token must be allowed on /web-ticket")
	}
	if !checkScope(mcpOnlyPAT, http.MethodPost, "/api/v1/mcp/tools") || checkScope(readOnlyPAT, http.MethodPost, "/api/v1/mcp") {
		t.Fatalf("unexpected MCP scope check behavior")
	}
	if !checkScope(customReadPAT, http.MethodGet, "/api/v1/spaces") || checkScope(customReadPAT, http.MethodGet, "/api/v1/ops/audit-logs") || checkScope(mcpOnlyPAT, http.MethodGet, "/api/v1/spaces") {
		t.Fatalf("unexpected read-only scope check behavior")
	}
	if checkScope(Principal{AuthMethod: AuthMethodBearer, TokenPrefix: "fdb_abc", Scopes: nil}, http.MethodGet, "/api/v1/spaces") {
		t.Fatalf("unscoped bearer PAT must fail closed")
	}
	if !checkScope(writePAT, http.MethodPost, "/api/v1/spaces") || checkScope(readOnlyPAT, http.MethodPost, "/api/v1/spaces") {
		t.Fatalf("unexpected write scope check behavior")
	}
	if !checkScope(desktopTok, http.MethodPost, "/api/v1/spaces") || !checkScope(desktopTok, http.MethodGet, "/api/v1/spaces") {
		t.Fatalf("desktop token with desktop scope should be allowed on workspace endpoints")
	}

	// RequireAuth with nil service returns 401.
	hNil := RequireAuth(nil, "")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	recNil := httptest.NewRecorder()
	hNil.ServeHTTP(recNil, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if recNil.Code != http.StatusUnauthorized {
		t.Fatalf("RequireAuth(nil) status = %d, want 401", recNil.Code)
	}

	// OptionalAuth with nil service passes through without principal.
	optPassed := false
	hOptNil := OptionalAuth(nil, "")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		optPassed = true
		if _, ok := PrincipalFromContext(r.Context()); ok {
			t.Errorf("expected no principal when svc is nil")
		}
		w.WriteHeader(http.StatusOK)
	}))
	recOptNil := httptest.NewRecorder()
	hOptNil.ServeHTTP(recOptNil, httptest.NewRequest(http.MethodGet, "/api/v1/public", nil))
	if !optPassed || recOptNil.Code != http.StatusOK {
		t.Fatalf("OptionalAuth(nil) did not pass through: passed=%v code=%d", optPassed, recOptNil.Code)
	}
}

func TestServiceAndRBAC_FullCoveragePG(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()
	bus := newRecordingEventBus()

	now := time.Date(2026, 4, 3, 15, 0, 0, 0, time.UTC)
	hasher := fdcrypto.NewPasswordHasher(4)
	svc := NewService(pool, bus,
		WithHasher(hasher),
		WithClock(func() time.Time { return now }),
		WithRateLimitDisabled(),
		WithAuthCacheTTL(30*time.Second),
		WithActivityFlushInterval(time.Hour),
	)
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	if svc.RateLimiter() == nil {
		t.Fatalf("expected non-nil RateLimiter()")
	}

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:       "RBAC Test Org",
		Mode:          ModeEnterprise,
		BaseCurrency:  "USD",
		DefaultLocale: "en",
		Username:      "owner_rbac",
		Password:      "OwnerPassword!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	t.Run("update_organization_and_localize_spaces", func(t *testing.T) {
		empty := "   "
		badMode := "invalid"
		badCurr := "US"
		badTZ := "Bad/Zone"
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty org_id err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, Name: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty name err = %v", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, Mode: &badMode}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("bad mode err = %v", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, BaseCurrency: &badCurr}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("bad currency err = %v", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, DefaultLocale: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty locale err = %v", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, DefaultTimezone: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty tz err = %v", err)
		}
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, DefaultTimezone: &badTZ}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("bad tz err = %v", err)
		}
		newName := "Updated Org"
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: uuid.NewString(), Name: &newName}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unknown org err = %v, want ErrNotFound", err)
		}

		modeOPC := ModeOPC
		currCNY := "cny"
		locZH := "zh-CN"
		tzSH := "Asia/Shanghai"
		updated, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{
			OrgID:           boot.Org.ID,
			Name:            &newName,
			Mode:            &modeOPC,
			BaseCurrency:    &currCNY,
			DefaultLocale:   &locZH,
			DefaultTimezone: &tzSH,
		})
		if err != nil {
			t.Fatalf("UpdateOrganization(zh-CN): %v", err)
		}
		if updated.Name != "Updated Org" || updated.Mode != ModeOPC || updated.BaseCurrency != "CNY" || updated.DefaultLocale != "zh-CN" || updated.DefaultTimezone != "Asia/Shanghai" {
			t.Fatalf("unexpected updated org: %+v", updated)
		}
		// Switch back to English to exercise English branch of localizeDefaultSpaces.
		locEN := "en"
		if _, err := svc.UpdateOrganization(ctx, UpdateOrganizationInput{OrgID: boot.Org.ID, DefaultLocale: &locEN}); err != nil {
			t.Fatalf("UpdateOrganization(en): %v", err)
		}
	})

	t.Run("desktop_tokens_list_revoke_rotate_and_activity_flush", func(t *testing.T) {
		adminU, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username: "admin_tok",
			Password: "AdminPassword!1",
			Role:     RoleAdmin,
		})
		if err != nil {
			t.Fatalf("CreateUser(admin_tok): %v", err)
		}
		memberU, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username: "member_tok",
			Password: "MemberPassword!1",
			Role:     RoleMember,
		})
		if err != nil {
			t.Fatalf("CreateUser(member_tok): %v", err)
		}

		// CreateDesktopToken variants: empty deviceName, plain deviceName, already-prefixed deviceName.
		dt1, err := svc.CreateDesktopToken(ctx, memberU, "", nil, nil)
		if err != nil {
			t.Fatalf("CreateDesktopToken(default): %v", err)
		}
		if dt1.Token.Name != "FDBase Desktop" || !strings.HasPrefix(dt1.RawToken, DesktopTokenPrefix) || dt1.Token.ExpiresAt == nil {
			t.Fatalf("unexpected dt1: %+v", dt1)
		}
		dt2, err := svc.CreateDesktopToken(ctx, memberU, "MacBook Pro", []string{"desktop", "read"}, nil)
		if err != nil {
			t.Fatalf("CreateDesktopToken(MacBook): %v", err)
		}
		if dt2.Token.Name != "Desktop: MacBook Pro" {
			t.Fatalf("dt2.Name = %q, want Desktop: MacBook Pro", dt2.Token.Name)
		}
		dt3, err := svc.CreateDesktopToken(ctx, memberU, "Desktop: Linux Box", nil, nil)
		if err != nil {
			t.Fatalf("CreateDesktopToken(prefixed): %v", err)
		}
		if dt3.Token.Name != "Desktop: Linux Box" {
			t.Fatalf("dt3.Name = %q, want Desktop: Linux Box", dt3.Token.Name)
		}

		// Authenticate desktop token -> touches activityBatcher -> FlushActivity writes last_used_at to PG17.
		pDT, err := svc.AuthenticateAPIToken(ctx, dt1.RawToken)
		if err != nil || !pDT.IsDesktopToken() {
			t.Fatalf("AuthenticateAPIToken(dt1): p=%+v err=%v", pDT, err)
		}
		if err := svc.FlushActivity(ctx); err != nil {
			t.Fatalf("FlushActivity: %v", err)
		}

		// ListAPITokens
		if _, err := svc.ListAPITokens(ctx, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("ListAPITokens(bad uuid) err = %v", err)
		}
		tokens, err := svc.ListAPITokens(ctx, memberU.ID)
		if err != nil || len(tokens) != 3 {
			t.Fatalf("ListAPITokens = (%d, %v), want 3", len(tokens), err)
		}

		// Owner token for admin-cannot-revoke-owner check.
		ownerTok, err := svc.CreateAPIToken(ctx, boot.User, "Owner PAT", []string{"*"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken(owner): %v", err)
		}

		// RevokeAPIToken guards
		if err := svc.RevokeAPIToken(ctx, memberU, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("RevokeAPIToken(bad uuid) err = %v", err)
		}
		if err := svc.RevokeAPIToken(ctx, memberU, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("RevokeAPIToken(not found) err = %v", err)
		}
		if err := svc.RevokeAPIToken(ctx, memberU, ownerTok.Token.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RevokeAPIToken(member -> owner) err = %v", err)
		}
		if err := svc.RevokeAPIToken(ctx, adminU, ownerTok.Token.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RevokeAPIToken(admin -> owner) err = %v", err)
		}
		// Admin revoking member token succeeds and invalidates cache.
		if err := svc.RevokeAPIToken(ctx, adminU, dt1.Token.ID); err != nil {
			t.Fatalf("RevokeAPIToken(admin -> member): %v", err)
		}
		if _, err := svc.AuthenticateAPIToken(ctx, dt1.RawToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("revoked dt1 should fail auth, got %v", err)
		}

		// RotateAPIToken guards & success paths
		disabledU := memberU
		disabledU.Status = StatusDisabled
		if _, err := svc.RotateAPIToken(ctx, disabledU, dt2.Token.ID, 30); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("RotateAPIToken(disabled) err = %v", err)
		}
		if _, err := svc.RotateAPIToken(ctx, memberU, "bad-uuid", 30); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("RotateAPIToken(bad uuid) err = %v", err)
		}
		if _, err := svc.RotateAPIToken(ctx, memberU, uuid.NewString(), 30); !errors.Is(err, ErrNotFound) {
			t.Fatalf("RotateAPIToken(not found) err = %v", err)
		}
		if _, err := svc.RotateAPIToken(ctx, adminU, dt2.Token.ID, 30); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RotateAPIToken(non-owner) err = %v", err)
		}
		if _, err := svc.RotateAPIToken(ctx, memberU, dt1.Token.ID, 30); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("RotateAPIToken(already revoked) err = %v", err)
		}

		// Rotate with explicit expiresInDays > 0.
		rot1, err := svc.RotateAPIToken(ctx, memberU, dt2.Token.ID, 14)
		if err != nil {
			t.Fatalf("RotateAPIToken(expiresInDays=14): %v", err)
		}
		if rot1.Token.Name != dt2.Token.Name || rot1.Token.ExpiresAt == nil {
			t.Fatalf("unexpected rot1: %+v", rot1)
		}
		if _, err := svc.AuthenticateAPIToken(ctx, dt2.RawToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("old dt2 should be revoked after rotation")
		}
		if _, err := svc.AuthenticateAPIToken(ctx, rot1.RawToken); err != nil {
			t.Fatalf("rotated token should authenticate: %v", err)
		}

		// Rotate with expiresInDays == 0 preserves original TTL duration.
		rot2, err := svc.RotateAPIToken(ctx, memberU, rot1.Token.ID, 0)
		if err != nil || rot2.Token.ExpiresAt == nil {
			t.Fatalf("RotateAPIToken(preserve TTL): rot2=%+v err=%v", rot2, err)
		}

		// Rotate non-expiring token preserves nil ExpiresAt.
		rotOwner, err := svc.RotateAPIToken(ctx, boot.User, ownerTok.Token.ID, 0)
		if err != nil || rotOwner.Token.ExpiresAt != nil {
			t.Fatalf("RotateAPIToken(nil expiry): rot=%+v err=%v", rotOwner, err)
		}
	})

	t.Run("middleware_pg_integration_optional_auth_and_must_change_password", func(t *testing.T) {
		mUser, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username: "mw_user",
			Password: "MwPassword!123",
			Role:     RoleMember,
		})
		if err != nil {
			t.Fatalf("CreateUser(mw_user): %v", err)
		}
		sess, err := svc.Login(ctx, "mw_user", "MwPassword!123", "127.0.0.1")
		if err != nil {
			t.Fatalf("Login(mw_user): %v", err)
		}
		patRead, err := svc.CreateAPIToken(ctx, mUser, "ReadOnly", []string{"read"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken(read): %v", err)
		}

		okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if p, ok := PrincipalFromContext(r.Context()); ok {
				w.Header().Set("X-User", p.User.Username)
			}
			w.WriteHeader(http.StatusOK)
		})

		optHandler := OptionalAuth(svc, "https://app.example.com")(okHandler)
		reqHandler := RequireAuth(svc, "https://app.example.com")(okHandler)

		// 1. OptionalAuth without credentials passes through.
		rec := httptest.NewRecorder()
		optHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
		if rec.Code != http.StatusOK || rec.Header().Get("X-User") != "" {
			t.Fatalf("OptionalAuth anonymous: code=%d user=%q", rec.Code, rec.Header().Get("X-User"))
		}

		// 2. OptionalAuth with valid cookie attaches Principal.
		rCookie := httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil)
		rCookie.AddCookie(&http.Cookie{Name: SessionCookieName, Value: sess.SessionToken})
		rec = httptest.NewRecorder()
		optHandler.ServeHTTP(rec, rCookie)
		if rec.Code != http.StatusOK || rec.Header().Get("X-User") != "mw_user" {
			t.Fatalf("OptionalAuth cookie: code=%d user=%q", rec.Code, rec.Header().Get("X-User"))
		}

		// 3. OptionalAuth with read-only bearer on POST returns 403 insufficient_scope.
		rBadScope := httptest.NewRequest(http.MethodPost, "/api/v1/spaces", nil)
		rBadScope.Header.Set("Authorization", "Bearer "+patRead.RawToken)
		rec = httptest.NewRecorder()
		optHandler.ServeHTTP(rec, rBadScope)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("OptionalAuth bad scope code = %d, want 403", rec.Code)
		}

		// 4. must_change_password=true blocks /api/v1/spaces on both RequireAuth and OptionalAuth,
		//    but allows /api/v1/auth/me.
		if _, err := pool.Exec(ctx, `UPDATE users SET must_change_password = true WHERE id = $1`, mUser.ID); err != nil {
			t.Fatalf("set must_change_password: %v", err)
		}
		svc.InvalidateUser(mUser.ID)

		rec = httptest.NewRecorder()
		reqHandler.ServeHTTP(rec, rCookie)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "password_change_required") {
			t.Fatalf("RequireAuth must_change_password: code=%d body=%s", rec.Code, rec.Body.String())
		}

		rec = httptest.NewRecorder()
		optHandler.ServeHTTP(rec, rCookie)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "password_change_required") {
			t.Fatalf("OptionalAuth must_change_password: code=%d body=%s", rec.Code, rec.Body.String())
		}

		rMe := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
		rMe.AddCookie(&http.Cookie{Name: SessionCookieName, Value: sess.SessionToken})
		rec = httptest.NewRecorder()
		reqHandler.ServeHTTP(rec, rMe)
		if rec.Code != http.StatusOK {
			t.Fatalf("RequireAuth allowlisted /auth/me code = %d, want 200", rec.Code)
		}

		// 5. Disabled user returns 401 user_disabled for both cookie and bearer token.
		if _, err := pool.Exec(ctx, `UPDATE users SET status = 'disabled' WHERE id = $1`, mUser.ID); err != nil {
			t.Fatalf("disable mw_user: %v", err)
		}
		svc.InvalidateUser(mUser.ID)

		rec = httptest.NewRecorder()
		reqHandler.ServeHTTP(rec, rCookie)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "user_disabled") {
			t.Fatalf("disabled cookie auth: code=%d body=%s", rec.Code, rec.Body.String())
		}
		rBearer := httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil)
		rBearer.Header.Set("Authorization", "Bearer "+patRead.RawToken)
		rec = httptest.NewRecorder()
		reqHandler.ServeHTTP(rec, rBearer)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "user_disabled") {
			t.Fatalf("disabled bearer auth: code=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("rbac_effective_perm_grants_roles_and_bus_invalidation", func(t *testing.T) {
		// Create department, users, and a space.
		var deptID, otherOrgID, otherDeptID, otherSpaceID, spaceID string
		if err := pool.QueryRow(ctx, `
			INSERT INTO departments (org_id, name) VALUES ($1, 'Engineering') RETURNING id::text
		`, boot.Org.ID).Scan(&deptID); err != nil {
			t.Fatalf("insert department: %v", err)
		}
		if err := pool.QueryRow(ctx, `
			INSERT INTO organizations (slug, name, mode) VALUES ('other-rbac-org', 'Other RBAC', 'enterprise') RETURNING id::text
		`).Scan(&otherOrgID); err != nil {
			t.Fatalf("insert other org: %v", err)
		}
		if err := pool.QueryRow(ctx, `
			INSERT INTO departments (org_id, name) VALUES ($1, 'Other Dept') RETURNING id::text
		`, otherOrgID).Scan(&otherDeptID); err != nil {
			t.Fatalf("insert other dept: %v", err)
		}
		if err := pool.QueryRow(ctx, `
			INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
			VALUES ($1, $2, 'team', 'team-eng', 'Team Eng', 'spaces/eng')
			RETURNING id::text
		`, boot.Org.ID, boot.User.ID).Scan(&spaceID); err != nil {
			t.Fatalf("insert space: %v", err)
		}
		if err := pool.QueryRow(ctx, `
			INSERT INTO spaces (org_id, kind, slug, name, mount_path)
			VALUES ($1, 'team', 'other-sp', 'Other Space', 'spaces/other')
			RETURNING id::text
		`, otherOrgID).Scan(&otherSpaceID); err != nil {
			t.Fatalf("insert other space: %v", err)
		}

		// GetUser / ListUsers error branches
		if _, err := svc.ListUsers(ctx, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("ListUsers(bad) err = %v", err)
		}
		if _, err := svc.GetUser(ctx, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("GetUser(bad) err = %v", err)
		}
		if _, err := svc.GetUser(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("GetUser(missing) err = %v", err)
		}
		gotOwner, err := svc.GetUser(ctx, boot.User.ID)
		if err != nil || gotOwner.ID != boot.User.ID {
			t.Fatalf("GetUser(owner): %+v err=%v", gotOwner, err)
		}

		// CreateUser with department + error branches
		engMember, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username:     "eng_mem",
			Password:     "EngPassword!123",
			Role:         RoleMember,
			DepartmentID: &deptID,
		})
		if err != nil {
			t.Fatalf("CreateUser(eng_mem): %v", err)
		}
		secondOwner, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username: "owner_two",
			Password: "OwnerTwo!123",
			Role:     RoleOwner,
		})
		if err != nil {
			t.Fatalf("CreateUser(owner_two): %v", err)
		}
		adminRBAC, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
			Username: "admin_rbac",
			Password: "AdminRbac!123",
			Role:     RoleAdmin,
		})
		if err != nil {
			t.Fatalf("CreateUser(admin_rbac): %v", err)
		}

		// UpdateUserRole guards + last-owner protection
		disabledActor := boot.User
		disabledActor.Status = StatusDisabled
		if _, err := svc.UpdateUserRole(ctx, disabledActor, engMember.ID, RoleFDE); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("UpdateUserRole(disabled) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, engMember, adminRBAC.ID, RoleMember); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpdateUserRole(member) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, boot.User, "bad-uuid", RoleFDE); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpdateUserRole(bad uuid) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, boot.User, boot.User.ID, RoleAdmin); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpdateUserRole(self) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, boot.User, engMember.ID, "invalid_role"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpdateUserRole(invalid role) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, adminRBAC, engMember.ID, RoleOwner); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpdateUserRole(admin->owner) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, boot.User, uuid.NewString(), RoleFDE); !errors.Is(err, ErrNotFound) {
			t.Fatalf("UpdateUserRole(not found) err = %v", err)
		}
		if _, err := svc.UpdateUserRole(ctx, adminRBAC, secondOwner.ID, RoleAdmin); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpdateUserRole(admin modify owner) err = %v", err)
		}
		// Demote secondOwner -> admin succeeds since boot.User is still active owner.
		if _, err := svc.UpdateUserRole(ctx, boot.User, secondOwner.ID, RoleAdmin); err != nil {
			t.Fatalf("UpdateUserRole(demote second owner): %v", err)
		}
		// Now only 1 active owner remains; trying to demote last owner (even via another owner simulation) fails.
		fakeOwner := secondOwner
		fakeOwner.Role = RoleOwner
		if _, err := svc.UpdateUserRole(ctx, fakeOwner, boot.User.ID, RoleAdmin); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpdateUserRole(last owner) err = %v, want ErrForbidden", err)
		}

		// DisableUser guards
		if err := svc.DisableUser(ctx, disabledActor, engMember.ID); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("DisableUser(disabled) err = %v", err)
		}
		if err := svc.DisableUser(ctx, engMember, adminRBAC.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("DisableUser(member) err = %v", err)
		}
		if err := svc.DisableUser(ctx, boot.User, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("DisableUser(bad uuid) err = %v", err)
		}
		if err := svc.DisableUser(ctx, boot.User, boot.User.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("DisableUser(self) err = %v", err)
		}
		if err := svc.DisableUser(ctx, boot.User, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("DisableUser(not found) err = %v", err)
		}
		if err := svc.DisableUser(ctx, adminRBAC, boot.User.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("DisableUser(admin->owner) err = %v", err)
		}

		// EffectiveSpacePerm & CanAccessSpace & UpsertSpaceGrant & DeleteSpaceGrant
		if _, err := svc.EffectiveSpacePerm(ctx, "bad", spaceID); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("EffectiveSpacePerm(bad user) err = %v", err)
		}
		if _, err := svc.EffectiveSpacePerm(ctx, engMember.ID, "bad"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("EffectiveSpacePerm(bad space) err = %v", err)
		}
		if perm, err := svc.EffectiveSpacePerm(ctx, uuid.NewString(), spaceID); err != nil || perm != PermNone {
			t.Fatalf("EffectiveSpacePerm(missing user) = (%q, %v), want (none, nil)", perm, err)
		}
		if perm, err := svc.EffectiveSpacePerm(ctx, boot.User.ID, spaceID); err != nil || perm != PermAdmin {
			t.Fatalf("EffectiveSpacePerm(owner) = (%q, %v), want (admin, nil)", perm, err)
		}
		// Second call hits L1 cache.
		if perm, err := svc.EffectiveSpacePerm(ctx, boot.User.ID, spaceID); err != nil || perm != PermAdmin {
			t.Fatalf("EffectiveSpacePerm(owner cached) = (%q, %v), want (admin, nil)", perm, err)
		}
		if perm, err := svc.EffectiveSpacePerm(ctx, boot.User.ID, otherSpaceID); err != nil || perm != PermNone {
			t.Fatalf("EffectiveSpacePerm(cross org space) = (%q, %v), want (none, nil)", perm, err)
		}
		if perm, err := svc.EffectiveSpacePerm(ctx, engMember.ID, spaceID); err != nil || perm != PermNone {
			t.Fatalf("EffectiveSpacePerm(member no grant) = (%q, %v), want (none, nil)", perm, err)
		}

		// UpsertSpaceGrant tenant isolation & validation errors.
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: "bad", SubjectID: engMember.ID, Permission: PermRead}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpsertSpaceGrant(bad subjectType) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectUser, SubjectID: engMember.ID, Permission: "super"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpsertSpaceGrant(bad perm) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: "bad", SubjectType: SubjectUser, SubjectID: engMember.ID, Permission: PermRead}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpsertSpaceGrant(bad spaceID) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectUser, SubjectID: "bad", Permission: PermRead}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("UpsertSpaceGrant(bad subjectID) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, engMember, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectUser, SubjectID: engMember.ID, Permission: PermRead}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpsertSpaceGrant(non-admin) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectOrg, SubjectID: otherOrgID, Permission: PermRead}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpsertSpaceGrant(cross org) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectUser, SubjectID: uuid.NewString(), Permission: PermRead}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("UpsertSpaceGrant(missing user) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectDepartment, SubjectID: uuid.NewString(), Permission: PermRead}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("UpsertSpaceGrant(missing dept) err = %v", err)
		}
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{SpaceID: spaceID, SubjectType: SubjectDepartment, SubjectID: otherDeptID, Permission: PermRead}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("UpsertSpaceGrant(cross org dept) err = %v", err)
		}

		// Grant department write permission -> EffectiveSpacePerm returns write!
		if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{
			SpaceID:     spaceID,
			SubjectType: SubjectDepartment,
			SubjectID:   deptID,
			Permission:  PermWrite,
		}); err != nil {
			t.Fatalf("UpsertSpaceGrant(department write): %v", err)
		}
		if perm, err := svc.EffectiveSpacePerm(ctx, engMember.ID, spaceID); err != nil || perm != PermWrite {
			t.Fatalf("EffectiveSpacePerm(dept write) = (%q, %v), want (write, nil)", perm, err)
		}
		if ok, err := svc.CanAccessSpace(ctx, engMember, spaceID, PermWrite); err != nil || !ok {
			t.Fatalf("CanAccessSpace(dept write) = (%v, %v), want (true, nil)", ok, err)
		}

		// DeleteSpaceGrant guards & success
		if err := svc.DeleteSpaceGrant(ctx, boot.User, spaceID, "bad", deptID); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("DeleteSpaceGrant(bad subjectType) err = %v", err)
		}
		if err := svc.DeleteSpaceGrant(ctx, boot.User, "bad", SubjectDepartment, deptID); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("DeleteSpaceGrant(bad spaceID) err = %v", err)
		}
		if err := svc.DeleteSpaceGrant(ctx, boot.User, spaceID, SubjectDepartment, "bad"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("DeleteSpaceGrant(bad subjectID) err = %v", err)
		}
		if err := svc.DeleteSpaceGrant(ctx, engMember, spaceID, SubjectDepartment, deptID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("DeleteSpaceGrant(non-admin) err = %v", err)
		}
		if err := svc.DeleteSpaceGrant(ctx, boot.User, spaceID, SubjectUser, engMember.ID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("DeleteSpaceGrant(missing) err = %v", err)
		}
		if err := svc.DeleteSpaceGrant(ctx, boot.User, spaceID, SubjectDepartment, deptID); err != nil {
			t.Fatalf("DeleteSpaceGrant(valid): %v", err)
		}
		// Cache invalidated -> EffectiveSpacePerm is back to none.
		if perm, err := svc.EffectiveSpacePerm(ctx, engMember.ID, spaceID); err != nil || perm != PermNone {
			t.Fatalf("EffectiveSpacePerm after delete = (%q, %v), want (none, nil)", perm, err)
		}

		// Test EventBus fallback invalidation handlers (malformed JSON -> InvalidateAllCaches; evt.SpaceID fallback).
		_ = bus.Publish(ctx, drivers.Event{Type: EventTypeAuthRevoked, Data: json.RawMessage(`{bad`)})
		_ = bus.Publish(ctx, drivers.Event{Type: EventTypeSpaceGrantsChanged, SpaceID: spaceID, Data: json.RawMessage(`{bad`)})
		_ = bus.Publish(ctx, drivers.Event{Type: EventTypeSpaceGrantsChanged, Data: json.RawMessage(`{bad`)})
	})

	t.Run("misc_helpers", func(t *testing.T) {
		if got := normalizeEmail("", "alice"); got != "alice@fdbase.local" {
			t.Fatalf("normalizeEmail empty = %q", got)
		}
		if got := normalizeEmail("  Bob@Example.COM ", "bob"); got != "bob@example.com" {
			t.Fatalf("normalizeEmail value = %q", got)
		}
		if got := parseNullableIP("fe80::1%en0"); got == nil || *got != "fe80::1" {
			t.Fatalf("parseNullableIP zone = %v", got)
		}
		if got := parseNullableIP("not-an-ip"); got != nil {
			t.Fatalf("parseNullableIP invalid = %v, want nil", *got)
		}

		// mapPGError codes: 23505, 23503, 22P02, 23514, other.
		if !errors.Is(mapPGError("op", &pgconn.PgError{Code: "23505", ConstraintName: "uq"}), ErrConflict) {
			t.Fatalf("23505 should map to ErrConflict")
		}
		if !errors.Is(mapPGError("op", &pgconn.PgError{Code: "23503", ConstraintName: "fk"}), ErrNotFound) {
			t.Fatalf("23503 should map to ErrNotFound")
		}
		if !errors.Is(mapPGError("op", &pgconn.PgError{Code: "22P02", Message: "bad uuid"}), ErrInvalidInput) {
			t.Fatalf("22P02 should map to ErrInvalidInput")
		}
		if !errors.Is(mapPGError("op", &pgconn.PgError{Code: "23514", Message: "check"}), ErrInvalidInput) {
			t.Fatalf("23514 should map to ErrInvalidInput")
		}

		// Nil-service safety helpers.
		var nilSvc *Service
		nilSvc.InvalidateUser("u1")
		nilSvc.InvalidateSpace("s1")
		nilSvc.InvalidateAllCaches()
		if err := nilSvc.FlushActivity(ctx); err != nil {
			t.Fatalf("nil FlushActivity err = %v", err)
		}
		if err := nilSvc.Close(ctx); err != nil {
			t.Fatalf("nil Close err = %v", err)
		}
		if nilSvc.RateLimiter() != nil {
			t.Fatalf("nil RateLimiter should be nil")
		}
		// Nil-pool EffectiveSpacePerm / CanAccessSpace / AuthenticateSession / AuthenticateAPIToken.
		noPoolSvc := NewService(nil, nil, WithAuthCacheTTL(0))
		if perm, err := noPoolSvc.EffectiveSpacePerm(ctx, uuid.NewString(), uuid.NewString()); err != nil || perm != PermNone {
			t.Fatalf("nil-pool EffectiveSpacePerm = (%q, %v)", perm, err)
		}
		if ok, err := noPoolSvc.CanAccessSpace(ctx, User{ID: uuid.NewString(), OrgID: uuid.NewString(), Status: StatusActive}, uuid.NewString(), PermRead); err != nil || ok {
			t.Fatalf("nil-pool CanAccessSpace = (%v, %v)", ok, err)
		}
		if _, err := noPoolSvc.AuthenticateSession(ctx, "some-tok"); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("nil-pool AuthenticateSession err = %v", err)
		}
		if _, err := noPoolSvc.AuthenticateAPIToken(ctx, "fdb_some-tok"); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("nil-pool AuthenticateAPIToken err = %v", err)
		}
	})
}
