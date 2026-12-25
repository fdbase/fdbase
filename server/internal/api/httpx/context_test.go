package httpx

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type fakeBasicStore struct {
	spaces  []storage.Space
	listErr error
	getErr  error
}

func (s *fakeBasicStore) ListSpaces(context.Context) ([]storage.Space, error) {
	if s.listErr != nil {
		return nil, s.listErr
	}
	return append([]storage.Space(nil), s.spaces...), nil
}

func (s *fakeBasicStore) GetSpaceBySlug(_ context.Context, orgID, slug string) (storage.Space, error) {
	if s.getErr != nil {
		return storage.Space{}, s.getErr
	}
	for _, sp := range s.spaces {
		if sp.Slug == slug && (sp.OrgID == "" || sp.OrgID == orgID) {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}

func (s *fakeBasicStore) CreateSpace(_ context.Context, in storage.CreateSpaceInput) (storage.Space, error) {
	sp := storage.Space{ID: "sp-new", OrgID: in.OrgID, Slug: in.Slug, Name: in.Name, Kind: in.Kind}
	s.spaces = append(s.spaces, sp)
	return sp, nil
}

func (s *fakeBasicStore) BackendName() string { return "fake" }

type fakeExtendedStore struct {
	fakeBasicStore
	accessible    []storage.Space
	accessibleErr error
}

func (s *fakeExtendedStore) GetSpaceDetail(context.Context, string) (storage.SpaceDetail, error) {
	return storage.SpaceDetail{}, storage.ErrNotFound
}
func (s *fakeExtendedStore) UpdateSpace(context.Context, string, storage.UpdateSpaceInput) (storage.SpaceDetail, error) {
	return storage.SpaceDetail{}, storage.ErrNotFound
}
func (s *fakeExtendedStore) DeleteSpace(context.Context, string, string) error {
	return nil
}
func (s *fakeExtendedStore) GetSpaceModelPolicy(context.Context, string) (string, error) {
	return "any", nil
}
func (s *fakeExtendedStore) ListAccessibleSpaces(context.Context, string, string, *string, bool, int) ([]storage.Space, error) {
	if s.accessibleErr != nil {
		return nil, s.accessibleErr
	}
	return s.accessible, nil
}
func (s *fakeExtendedStore) ReconcilePlaceholderPersonalSpace(context.Context, string) {}

type customStatusCodedErr struct {
	status int
	code   string
	msg    string
}

func (e customStatusCodedErr) Error() string     { return e.msg }
func (e customStatusCodedErr) HTTPStatus() int   { return e.status }
func (e customStatusCodedErr) ErrorCode() string { return e.code }

type hijackableRecorder struct {
	*httptest.ResponseRecorder
	hijacked bool
	flushed  bool
}

func (h *hijackableRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h.hijacked = true
	return nil, nil, nil
}

func (h *hijackableRecorder) Flush() {
	h.flushed = true
	h.ResponseRecorder.Flush()
}

type nonHijackableWriter struct {
	hdr  http.Header
	code int
	body []byte
}

func (w *nonHijackableWriter) Header() http.Header         { return w.hdr }
func (w *nonHijackableWriter) WriteHeader(code int)        { w.code = code }
func (w *nonHijackableWriter) Write(p []byte) (int, error) { w.body = append(w.body, p...); return len(p), nil }

type loopUnwrapWriter struct {
	*nonHijackableWriter
}

func (w *loopUnwrapWriter) Unwrap() http.ResponseWriter { return w }

type fakeRegExt struct{ slug string }

func (f *fakeRegExt) Manifest() *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + f.slug,
		Slug:          f.slug,
		Name:          map[string]string{"en": "Reg Demo"},
		Version:       "1.0.0",
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}
func (f *fakeRegExt) Init(context.Context, map[string]any) error { return nil }
func (f *fakeRegExt) Start(context.Context) error                { return nil }
func (f *fakeRegExt) Stop(context.Context) error                 { return nil }
func (f *fakeRegExt) Health(context.Context) extsdk.HealthStatus {
	return extsdk.HealthStatus{State: "ready"}
}

func openIsolatedHttpxPG(t *testing.T) (*db.Manager, *auth.Service, *storage.PostgresStore) {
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
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping PG-backed httpx auth test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_httpx_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 6})
	if err != nil {
		t.Fatalf("connect isolated db: %v", err)
	}
	t.Cleanup(testMgr.Close)

	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return testMgr, auth.NewService(testMgr.Pooled(), nil), storage.NewPostgresStore(testMgr.Pooled())
}

func TestHumaOnlyRegistrarAndRequestMetaHelpers(t *testing.T) {
	called := false
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Test", "1.0.0"))
	reg := HumaOnlyRegistrar(func(huma.API) { called = true })
	reg.RegisterHuma(api)
	reg.RegisterRaw(r, nil)
	if !called {
		t.Fatal("expected HumaOnlyRegistrar to invoke callback")
	}
	var nilReg HumaOnlyRegistrar
	nilReg.RegisterHuma(api)

	// CaptureRequestMeta + MetaFromContext
	var captured RequestMeta
	mw := CaptureRequestMeta([]string{"10.0.0.0/8"}, "")
	h := mw(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		captured = MetaFromContext(req.Context())
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "http://internal.local/test", nil)
	req.RemoteAddr = "10.1.2.3:4321"
	req.Header.Set("X-Forwarded-For", "203.0.113.5")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", "app.example.com, proxy.internal")
	req.Header.Set("Authorization", "Bearer tok-secret-123")
	req.Header.Set("User-Agent", "fdbase-test/1.0")
	req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: " sess-abc "})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if !captured.IsSecure {
		t.Fatalf("expected IsSecure=true behind trusted proxy")
	}
	if captured.ClientIP != "203.0.113.5" {
		t.Fatalf("ClientIP = %q, want 203.0.113.5", captured.ClientIP)
	}
	if captured.SessionCookie != "sess-abc" || captured.BearerToken != "tok-secret-123" {
		t.Fatalf("unexpected credentials in meta: %+v", captured)
	}
	if captured.Origin != "https://app.example.com" {
		t.Fatalf("Origin = %q, want https://app.example.com", captured.Origin)
	}
	if captured.UserAgent != "fdbase-test/1.0" {
		t.Fatalf("UserAgent = %q", captured.UserAgent)
	}

	// Nil context meta
	if m := MetaFromContext(nil); m.Origin != "" || m.ClientIP != "" {
		t.Fatalf("expected empty RequestMeta for nil ctx, got %+v", m)
	}

	// ResolveCanonicalOrigin variants
	if got := ResolveCanonicalOrigin(nil, "https://public.example.com/"); got != "https://public.example.com" {
		t.Fatalf("publicURL origin = %q", got)
	}
	if got := ResolveCanonicalOrigin(nil, "not-a-valid-url"); got != "http://localhost:8080" {
		t.Fatalf("fallback origin = %q", got)
	}
	tlsReq := httptest.NewRequest(http.MethodGet, "https://direct.example.com/x", nil)
	tlsReq.TLS = &tls.ConnectionState{}
	if got := ResolveCanonicalOrigin(tlsReq, ""); got != "https://direct.example.com" {
		t.Fatalf("tls origin = %q", got)
	}

	// ExtractBearerToken & ExtractClientIP
	if ExtractBearerToken(nil) != "" {
		t.Fatal("nil request should return empty bearer")
	}
	noAuthReq := httptest.NewRequest(http.MethodGet, "/", nil)
	noAuthReq.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
	if ExtractBearerToken(noAuthReq) != "" {
		t.Fatal("Basic auth should not match Bearer")
	}
	noAuthReq.RemoteAddr = "192.0.2.9:8080"
	if ip := ExtractClientIP(noAuthReq); ip != "192.0.2.9" {
		t.Fatalf("ExtractClientIP = %q", ip)
	}
	noAuthReq.RemoteAddr = "192.0.2.10"
	if ip := ExtractClientIP(noAuthReq); ip != "192.0.2.10" {
		t.Fatalf("ExtractClientIP without port = %q", ip)
	}

	// Session cookie builders
	futureCookie := BuildSessionCookieHeader("raw-tok", time.Now().Add(time.Hour), true)
	if !strings.Contains(futureCookie, "HttpOnly") || !strings.Contains(futureCookie, "Secure") || !strings.Contains(futureCookie, "raw-tok") {
		t.Fatalf("unexpected future cookie header: %q", futureCookie)
	}
	pastCookie := BuildSessionCookieHeader("raw-tok", time.Now().Add(-time.Minute), false)
	if strings.Contains(pastCookie, "Max-Age=-") {
		t.Fatalf("expired cookie should clamp Max-Age to 0, got %q", pastCookie)
	}
	clearCookie := BuildClearSessionCookieHeader(true)
	if !strings.Contains(clearCookie, "Max-Age=0") && !strings.Contains(clearCookie, "Expires=Thu, 01 Jan 1970") {
		t.Fatalf("unexpected clear cookie header: %q", clearCookie)
	}
}

func TestPrincipalAndAuthContextHelpers(t *testing.T) {
	bg := context.Background()

	// Fallbacks when no principal in ctx
	if CurrentOrgID(bg) != DefaultOrgID {
		t.Fatalf("CurrentOrgID default = %q", CurrentOrgID(bg))
	}
	if CurrentUserID(bg) != "" {
		t.Fatalf("CurrentUserID default = %q", CurrentUserID(bg))
	}
	if a := CurrentActor(bg); a.Type != ActorTypeUser || a.ID != DefaultLocalActorID {
		t.Fatalf("CurrentActor default = %+v", a)
	}
	if !CanViewSensitiveColumns(bg, nil) {
		t.Fatal("nil authSvc should allow viewing sensitive columns")
	}
	if _, err := RequireAdminOrOwner(bg, nil); err != nil {
		t.Fatalf("nil authSvc RequireAdminOrOwner: %v", err)
	}
	if _, err := RequireSessionCookie(bg, nil); err != nil {
		t.Fatalf("nil authSvc RequireSessionCookie: %v", err)
	}
	if err := CheckSpacePermission(bg, nil, "sp-1", auth.PermRead); err != nil {
		t.Fatalf("nil authSvc CheckSpacePermission: %v", err)
	}
	if _, err := RequireMemberOrWriteAccess(bg, nil, nil); err != nil {
		t.Fatalf("nil authSvc RequireMemberOrWriteAccess: %v", err)
	}
	if uid, role, perm, err := ResolveCallerSpacePerm(bg, nil, "sp-1"); err != nil || uid != "local-dev" || role != auth.RoleOwner || perm != auth.PermAdmin {
		t.Fatalf("nil authSvc ResolveCallerSpacePerm = (%q,%q,%q,%v)", uid, role, perm, err)
	}

	// Non-nil authSvc without principal -> 401
	dummyAuth := &auth.Service{}
	if CanViewSensitiveColumns(bg, dummyAuth) {
		t.Fatal("missing principal should not view sensitive columns")
	}
	if _, err := RequireAdminOrOwner(bg, dummyAuth); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 RequireAdminOrOwner, got %v", err)
	}
	if _, err := RequireSessionCookie(bg, dummyAuth); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 RequireSessionCookie, got %v", err)
	}
	if err := CheckSpacePermission(bg, dummyAuth, "sp-1", auth.PermRead); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 CheckSpacePermission, got %v", err)
	}
	if _, err := ListAccessibleSpaces(bg, dummyAuth, nil, auth.PermRead); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 ListAccessibleSpaces, got %v", err)
	}
	if _, err := RequireMemberOrWriteAccess(bg, dummyAuth, nil); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 RequireMemberOrWriteAccess, got %v", err)
	}
	if _, _, _, err := ResolveCallerSpacePerm(bg, dummyAuth, "sp-1"); err == nil || err.(huma.StatusError).GetStatus() != http.StatusUnauthorized {
		t.Fatalf("expected 401 ResolveCallerSpacePerm, got %v", err)
	}

	// With principals of various roles/methods
	memberCtx := auth.WithPrincipal(bg, auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "u-member", Role: auth.RoleMember, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodBearer,
	})
	if CurrentOrgID(memberCtx) != "org-1" || CurrentUserID(memberCtx) != "u-member" {
		t.Fatalf("unexpected org/user from ctx")
	}
	if a := CurrentActor(memberCtx); a.ID != "u-member" {
		t.Fatalf("unexpected actor: %+v", a)
	}
	if CanViewSensitiveColumns(memberCtx, dummyAuth) {
		t.Fatal("member should not view sensitive columns")
	}
	if _, err := RequireAdminOrOwner(memberCtx, dummyAuth); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 RequireAdminOrOwner for member, got %v", err)
	}
	if _, err := RequireSessionCookie(memberCtx, dummyAuth); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 RequireSessionCookie for API token, got %v", err)
	}

	ownerCtx := auth.WithPrincipal(bg, auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "u-owner", Role: auth.RoleOwner, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	})
	if !CanViewSensitiveColumns(ownerCtx, dummyAuth) {
		t.Fatal("owner should view sensitive columns")
	}
	if _, err := RequireAdminOrOwner(ownerCtx, dummyAuth); err != nil {
		t.Fatalf("owner RequireAdminOrOwner failed: %v", err)
	}
	if _, err := RequireSessionCookie(ownerCtx, dummyAuth); err != nil {
		t.Fatalf("owner RequireSessionCookie failed: %v", err)
	}
	if _, err := RequireMemberOrWriteAccess(ownerCtx, dummyAuth, nil); err != nil {
		t.Fatalf("owner RequireMemberOrWriteAccess failed: %v", err)
	}

	// Inactive user & viewer rejections
	disabledCtx := auth.WithPrincipal(bg, auth.Principal{
		Org:  auth.Organization{ID: "org-1"},
		User: auth.User{ID: "u-dis", Role: auth.RoleMember, Status: auth.StatusDisabled},
	})
	if spaces, err := ListAccessibleSpaces(disabledCtx, dummyAuth, nil, auth.PermRead); err != nil || len(spaces) != 0 {
		t.Fatalf("disabled user ListAccessibleSpaces = (%v,%v)", spaces, err)
	}
	if _, err := RequireMemberOrWriteAccess(disabledCtx, dummyAuth, nil); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 for disabled user, got %v", err)
	}
	viewerCtx := auth.WithPrincipal(bg, auth.Principal{
		Org:  auth.Organization{ID: "org-1"},
		User: auth.User{ID: "u-view", Role: extsdk.RoleViewer, Status: auth.StatusActive},
	})
	if _, err := RequireMemberOrWriteAccess(viewerCtx, dummyAuth, nil); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer, got %v", err)
	}

	// ResolveSpaceID + ListAccessibleSpaces with fake basic/extended stores
	basicStore := &fakeBasicStore{spaces: []storage.Space{{ID: "sp-a", OrgID: DefaultOrgID, Slug: "alpha"}}}
	if id, err := ResolveSpaceID(bg, basicStore, "explicit-id", "alpha"); err != nil || id != "explicit-id" {
		t.Fatalf("ResolveSpaceID explicit = (%q,%v)", id, err)
	}
	if id, err := ResolveSpaceID(bg, basicStore, "", "alpha"); err != nil || id != "sp-a" {
		t.Fatalf("ResolveSpaceID slug = (%q,%v)", id, err)
	}
	if _, err := ResolveSpaceID(bg, basicStore, "", "missing"); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("ResolveSpaceID missing = %v", err)
	}
	if id, err := ResolveSpaceID(bg, nil, "", ""); err != nil || id != "" {
		t.Fatalf("ResolveSpaceID empty = (%q,%v)", id, err)
	}
	if list, err := ListAccessibleSpaces(bg, nil, nil, auth.PermRead); err != nil || len(list) != 0 {
		t.Fatalf("nil store ListAccessibleSpaces = (%v,%v)", list, err)
	}
	if list, err := ListAccessibleSpaces(bg, nil, basicStore, auth.PermRead); err != nil || len(list) != 1 {
		t.Fatalf("nil auth ListAccessibleSpaces = (%v,%v)", list, err)
	}

	// ExtendedStore path in ListAccessibleSpaces + RequireMemberOrWriteAccess for member
	extStore := &fakeExtendedStore{
		accessible: []storage.Space{
			{ID: "sp-pers", Kind: "personal", Slug: "personal-u"},
		},
	}
	if _, err := RequireMemberOrWriteAccess(memberCtx, dummyAuth, extStore); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("member with only personal writable space should get 403, got %v", err)
	}
	extStore.accessible = append(extStore.accessible, storage.Space{ID: "sp-dept", Kind: "department", Slug: "eng"})
	if _, err := RequireMemberOrWriteAccess(memberCtx, dummyAuth, extStore); err != nil {
		t.Fatalf("member with shared writable space should succeed, got %v", err)
	}
	extStore.accessibleErr = storage.ErrInvalid
	if _, err := RequireMemberOrWriteAccess(memberCtx, dummyAuth, extStore); err == nil || err.(huma.StatusError).GetStatus() != http.StatusBadRequest {
		t.Fatalf("expected mapped 400 when extStore errors, got %v", err)
	}
	if spaces, err := ListAccessibleSpaces(ownerCtx, dummyAuth, nil, "unknown-perm"); err != nil || len(spaces) != 0 {
		t.Fatalf("nil store with auth should return empty slice, got (%v,%v)", spaces, err)
	}
}

func TestUIManifestHelpersAndAuthenticateOptional_PG17(t *testing.T) {
	// ETagMatches
	if ETagMatches("", `"sha256:abc"`) || ETagMatches(`"sha256:abc"`, "") {
		t.Fatal("empty ETag/If-None-Match must not match")
	}
	if !ETagMatches("*", `"sha256:abc"`) {
		t.Fatal("wildcard * should match")
	}
	if !ETagMatches(`"other", W/"sha256:abc"`, `"sha256:abc"`) {
		t.Fatal("weak ETag in list should match")
	}
	if ETagMatches(`w/"different"`, `"sha256:abc"`) {
		t.Fatal("mismatched ETag should not match")
	}

	// ExtsdkPrincipalFromAuth
	cookieP := ExtsdkPrincipalFromAuth(auth.Principal{
		User:       auth.User{ID: "u1", Role: auth.RoleAdmin},
		Org:        auth.Organization{ID: "o1"},
		AuthMethod: auth.AuthMethodCookie,
	}, true, true)
	if cookieP.UserID != "u1" || len(cookieP.Scopes) != 1 || cookieP.Scopes[0] != "*" {
		t.Fatalf("unexpected cookie extsdk principal: %+v", cookieP)
	}
	localP := ExtsdkPrincipalFromAuth(auth.Principal{}, false, false)
	if localP.UserID != "local-dev" || localP.Role != auth.RoleOwner {
		t.Fatalf("unexpected auth-disabled principal: %+v", localP)
	}
	anonP := ExtsdkPrincipalFromAuth(auth.Principal{}, false, true)
	if anonP.Role != extsdk.RoleViewer || anonP.UserID != "" {
		t.Fatalf("unexpected anonymous principal: %+v", anonP)
	}

	// BuildUIManifest with ExtRegistry + PG capability + minimal profile + zh-CN title fallback
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()
	c.SetPGCapabilities("pg.extension:vector")
	reg := registry.New()
	if err := reg.Register(&fakeRegExt{slug: "ext-reg-demo"}); err != nil {
		t.Fatalf("reg.Register: %v", err)
	}
	_ = c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-zh-only",
		slots: []extsdk.UISlotContribution{
			{
				ID:    "slot-zh",
				Slot:  extsdk.UISlotNavWorkspace,
				Title: map[string]string{"zh-CN": "中文导航"},
				Props: map[string]any{"nav_key": "zh", "capability": "fts", "render_tier": "l1_native"},
			},
		},
	})
	_ = c.ActivatePlugin(ctx, "ext-zh-only")

	man := BuildUIManifest(ctx, UIManifestOptions{
		Profile:         "enterprise",
		Container:       c,
		ExtRegistry:     reg,
		RefineryEnabled: true,
		Principal:       extsdk.Principal{Role: "owner", Scopes: []string{"*"}},
	})
	if !man.Capabilities["pgvector"] || !man.Capabilities["rag_pgvector"] || !man.Capabilities["refinery"] {
		t.Fatalf("expected pgvector/rag/refinery active: %+v", man.Capabilities)
	}
	if len(man.Extensions) != 2 || len(man.Slots) != 1 || man.Slots[0].Title != "中文导航" || man.Slots[0].Capability != "fts" {
		t.Fatalf("unexpected manifest extensions/slots: ext=%+v slots=%+v", man.Extensions, man.Slots)
	}
	minMan := BuildUIManifest(ctx, UIManifestOptions{Profile: "minimal", HasPGVector: true, RefineryEnabled: true})
	if minMan.Capabilities["rag_pgvector"] || minMan.Capabilities["refinery"] {
		t.Fatalf("minimal profile must disable rag_pgvector & refinery: %+v", minMan.Capabilities)
	}

	// AuthenticateOptional nil / context / nil authSvc
	if _, ok := AuthenticateOptional(nil, nil); ok {
		t.Fatal("nil request must return false")
	}
	ctxReq := httptest.NewRequest(http.MethodGet, "/", nil)
	ctxReq = ctxReq.WithContext(auth.WithPrincipal(ctxReq.Context(), auth.Principal{User: auth.User{ID: "from-ctx"}}))
	if p, ok := AuthenticateOptional(ctxReq, nil); !ok || p.User.ID != "from-ctx" {
		t.Fatalf("expected principal from ctx, got (%+v,%v)", p, ok)
	}
	plainReq := httptest.NewRequest(http.MethodGet, "/", nil)
	if _, ok := AuthenticateOptional(plainReq, nil); ok {
		t.Fatal("nil authSvc without ctx principal should return false")
	}

	// PG17 real authService tests: AuthenticateOptional (Bearer + Cookie), CheckSpacePermission, ListAccessibleSpaces fallback, ResolveCallerSpacePerm
	_, authSvc, pgStore := openIsolatedHttpxPG(t)
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Httpx Org",
		Username:    "owner1",
		DisplayName: "Owner One",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	memberUser, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member1",
		DisplayName: "Member One",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	tok, err := authSvc.CreateAPIToken(ctx, boot.User, "ci-token", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}

	bearerReq := httptest.NewRequest(http.MethodGet, "/", nil)
	bearerReq.Header.Set("Authorization", "Bearer "+tok.RawToken)
	if p, ok := AuthenticateOptional(bearerReq, authSvc); !ok || p.User.ID != boot.User.ID {
		t.Fatalf("AuthenticateOptional bearer failed: (%+v,%v)", p, ok)
	}

	cookieReq := httptest.NewRequest(http.MethodGet, "/", nil)
	cookieReq.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: boot.SessionToken})
	if p, ok := AuthenticateOptional(cookieReq, authSvc); !ok || p.User.ID != boot.User.ID {
		t.Fatalf("AuthenticateOptional cookie failed: (%+v,%v)", p, ok)
	}

	badReq := httptest.NewRequest(http.MethodGet, "/", nil)
	badReq.Header.Set("Authorization", "Bearer invalid-token")
	if _, ok := AuthenticateOptional(badReq, authSvc); ok {
		t.Fatal("invalid token must not authenticate")
	}

	// Create a private space and test CheckSpacePermission, ResolveCallerSpacePerm, and basicStore fallback in ListAccessibleSpaces
	sp, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   boot.Org.ID,
		OwnerID: boot.User.ID,
		Slug:    "secret-lab",
		Name:    "Secret Lab",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}
	memCtx := auth.WithPrincipal(ctx, auth.Principal{Org: boot.Org, User: memberUser, AuthMethod: auth.AuthMethodCookie})
	if err := CheckSpacePermission(memCtx, authSvc, sp.ID, auth.PermRead); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 for member without grant, got %v", err)
	}
	if _, _, _, err := ResolveCallerSpacePerm(memCtx, authSvc, sp.ID); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 ResolveCallerSpacePerm without grant, got %v", err)
	}

	// Grant read to member and verify both ExtendedStore and non-ExtendedStore ListAccessibleSpaces
	if _, err := authSvc.UpsertSpaceGrant(ctx, boot.User, auth.UpsertSpaceGrantInput{
		SpaceID:     sp.ID,
		SubjectType: auth.SubjectUser,
		SubjectID:   memberUser.ID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant: %v", err)
	}
	if err := CheckSpacePermission(memCtx, authSvc, sp.ID, auth.PermRead); err != nil {
		t.Fatalf("expected member read permission after grant: %v", err)
	}
	if uid, role, perm, err := ResolveCallerSpacePerm(memCtx, authSvc, sp.ID); err != nil || uid != memberUser.ID || role != auth.RoleMember || perm != auth.PermRead {
		t.Fatalf("ResolveCallerSpacePerm = (%q,%q,%q,%v)", uid, role, perm, err)
	}
	nonExtStore := &fakeBasicStore{spaces: []storage.Space{
		sp,
		{ID: "other-org-sp", OrgID: "00000000-0000-0000-0000-000000009999", Slug: "foreign"},
	}}
	accessible, err := ListAccessibleSpaces(memCtx, authSvc, nonExtStore, auth.PermRead)
	if err != nil || len(accessible) != 1 || accessible[0].ID != sp.ID {
		t.Fatalf("non-extended ListAccessibleSpaces = (%+v,%v)", accessible, err)
	}
	nonExtStore.listErr = storage.ErrInvalid
	if _, err := ListAccessibleSpaces(memCtx, authSvc, nonExtStore, auth.PermRead); err == nil || err.(huma.StatusError).GetStatus() != http.StatusBadRequest {
		t.Fatalf("expected 400 on basicStore ListSpaces error, got %v", err)
	}
}

func TestErrorMappersAndWritersEdgeCases(t *testing.T) {
	// RegisterErrorMapper nil & valid, RegisterCodedErrorMapper nil & unregister
	RegisterErrorMapper(nil)
	unregNil := RegisterCodedErrorMapper(nil)
	unregNil()

	sentinel := errors.New("sentinel-custom-domain")
	unreg := RegisterCodedErrorMapper(func(err error) (int, string) {
		if errors.Is(err, sentinel) {
			return http.StatusTeapot, "TEAPOT_ERR"
		}
		return 0, ""
	})
	if st := MapErrStatus(sentinel); st != http.StatusTeapot {
		t.Fatalf("MapErrStatus = %d, want 418", st)
	}
	if code := MapErrCode(sentinel); code != "TEAPOT_ERR" {
		t.Fatalf("MapErrCode = %q, want TEAPOT_ERR", code)
	}
	unreg()
	unreg() // idempotent
	if st := MapErrStatus(sentinel); st != http.StatusInternalServerError {
		t.Fatalf("after unregister MapErrStatus = %d, want 500", st)
	}

	// Self-describing HTTPStatusError + CodedError interfaces
	selfErr := customStatusCodedErr{status: http.StatusInsufficientStorage, code: "CUSTOM_DISK_FULL", msg: "disk full"}
	if MapErrStatus(selfErr) != http.StatusInsufficientStorage || MapErrCode(selfErr) != "CUSTOM_DISK_FULL" {
		t.Fatalf("self-describing err failed: status=%d code=%q", MapErrStatus(selfErr), MapErrCode(selfErr))
	}

	// GatewayErrorToHuma & MapGatewayErr
	if GatewayErrorToHuma(nil) != nil || MapGatewayErr(nil) != nil || MapErr(nil) != nil {
		t.Fatal("nil errors must return nil")
	}
	ge := gateway.NewGatewayError("GW_UPSTREAM_DOWN", "upstream unreachable").WithStatus(http.StatusBadGateway)
	humaGE := MapGatewayErr(ge)
	gse, ok := humaGE.(*gatewayStatusError)
	if !ok || gse.GetStatus() != http.StatusBadGateway || gse.Error() != "upstream unreachable" || gse.ContentType("") != "application/json" {
		t.Fatalf("unexpected gatewayStatusError: %#v", humaGE)
	}
	var nilGSE *gatewayStatusError
	if nilGSE.GetStatus() != http.StatusInternalServerError || nilGSE.Error() != "" {
		t.Fatalf("unexpected nil gatewayStatusError methods")
	}
	if MapGatewayErr(storage.ErrNotFound).(huma.StatusError).GetStatus() != http.StatusNotFound {
		t.Fatal("MapGatewayErr should delegate non-gateway errors to MapErr")
	}

	// NewCodedError defaults
	ce := NewCodedError(0, "", "boom")
	if ce.(huma.StatusError).GetStatus() != http.StatusInternalServerError {
		t.Fatalf("expected 500 default status, got %d", ce.(huma.StatusError).GetStatus())
	}

	// WriteRawErr, WriteHumaOrPlainErr, WriteJSONStatusError
	rec := httptest.NewRecorder()
	WriteRawErr(rec, errors.New("raw boom"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("WriteRawErr code=%d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal WriteRawErr payload: %v", err)
	}
	if payload["code"] != "INTERNAL_ERROR" || payload["error"] != "internal server error" || payload["detail"] != "internal server error" || payload["status"] != float64(http.StatusInternalServerError) {
		t.Fatalf("unexpected WriteRawErr payload: %+v", payload)
	}
	if strings.Contains(rec.Body.String(), "raw boom") {
		t.Fatalf("WriteRawErr leaked internal error detail in body: %s", rec.Body.String())
	}

	rec = httptest.NewRecorder()
	WriteHumaOrPlainErr(rec, NewCodedError(http.StatusForbidden, "CUSTOM_FORBID", "no entry"))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("WriteHumaOrPlainErr code=%d", rec.Code)
	}
	payload = map[string]any{}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal WriteHumaOrPlainErr payload: %v", err)
	}
	if payload["code"] != "CUSTOM_FORBID" || payload["status"] != float64(http.StatusForbidden) || payload["title"] != "Forbidden" {
		t.Fatalf("unexpected WriteHumaOrPlainErr payload: %+v", payload)
	}

	rec = httptest.NewRecorder()
	WriteHumaOrPlainErr(rec, errors.New("plain 500"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("WriteHumaOrPlainErr plain code=%d", rec.Code)
	}

	rec = httptest.NewRecorder()
	WriteJSONStatusError(rec, http.StatusBadGateway, "upstream failed")
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("WriteJSONStatusError code=%d", rec.Code)
	}

	// ServerErrorLogger + CaptureServerErrorBody edge cases (nil next, Flush, Hijack, Unwrap, large body truncation)
	if ServerErrorLogger()(nil) != nil || CaptureServerErrorBody()(nil) != nil {
		t.Fatal("middleware with nil next should return nil")
	}
	// CaptureServerErrorBody without parent ServerErrorLogger passes through
	passRec := httptest.NewRecorder()
	CaptureServerErrorBody()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})).ServeHTTP(passRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if passRec.Code != http.StatusOK {
		t.Fatalf("pass-through failed: %d", passRec.Code)
	}

	// Test Flush / Hijack / Unwrap on both serverErrorResponseWriter and errorBodyCaptureWriter
	hr := &hijackableRecorder{ResponseRecorder: httptest.NewRecorder()}
	chain := ServerErrorLogger()(CaptureServerErrorBody()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, ok := w.(interface{ Unwrap() http.ResponseWriter }); ok {
			if u.Unwrap() == nil {
				t.Error("expected non-nil Unwrap")
			}
		}
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		if hj, ok := w.(http.Hijacker); ok {
			_, _, _ = hj.Hijack()
		}
		w.WriteHeader(http.StatusInternalServerError)
		// Write > 2048 bytes to hit buffer cap truncation
		_, _ = w.Write([]byte(strings.Repeat("x", 3000)))
	})))
	chain.ServeHTTP(hr, httptest.NewRequest(http.MethodGet, "/boom", nil))
	if !hr.flushed || !hr.hijacked {
		t.Fatalf("expected Flush & Hijack delegated: flushed=%v hijacked=%v", hr.flushed, hr.hijacked)
	}

	// Non-hijackable writer returns error from Hijack() and handles attachWriterError loop guard
	nhw := &nonHijackableWriter{hdr: http.Header{}}
	sew := &serverErrorResponseWriter{ResponseWriter: nhw, status: http.StatusInternalServerError}
	if _, _, err := sew.Hijack(); err == nil {
		t.Fatal("expected Hijack error on non-hijackable writer")
	}
	sew.Flush()
	if sew.Unwrap() != nhw {
		t.Fatal("serverErrorResponseWriter.Unwrap mismatch")
	}
	ecw := &errorBodyCaptureWriter{ResponseWriter: nhw, parent: sew, status: http.StatusInternalServerError}
	if _, _, err := ecw.Hijack(); err == nil {
		t.Fatal("expected errorBodyCaptureWriter.Hijack error on non-hijackable writer")
	}
	ecw.Flush()
	ecw.SetErrorMessage("explicit err\r\nline2")
	if sew.resolvedErrorMessage() != "explicit err line2" {
		t.Fatalf("resolvedErrorMessage = %q", sew.resolvedErrorMessage())
	}

	loopW := &loopUnwrapWriter{nonHijackableWriter: nhw}
	if attachWriterError(loopW, "msg") {
		t.Fatal("self-looping Unwrap should return false")
	}
	if truncateServerErrorMessage("") != "" {
		t.Fatal("empty truncate should return empty")
	}
	if got := truncateServerErrorMessage(strings.Repeat("a", maxLoggedServerErrorChars+50)); !strings.HasSuffix(got, "...(truncated)") {
		t.Fatalf("expected truncation suffix, got len=%d", len(got))
	}
}

func TestCaptureRequestMeta_HTTPSPublicURLAndLocale(t *testing.T) {
	var gotSecure RequestMeta
	mwHTTPS := CaptureRequestMeta(nil, "https://fdbase.example.com")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSecure = MetaFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/auth/login", nil)
	req.RemoteAddr = "172.18.0.1:45678"
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("X-FDBase-Locale", "en")
	mwHTTPS.ServeHTTP(httptest.NewRecorder(), req)
	if !gotSecure.IsSecure {
		t.Fatalf("expected meta.IsSecure=true when publicURL is https://")
	}
	if gotSecure.AcceptLanguage != "en-US,en;q=0.9" || gotSecure.Locale != "en" {
		t.Fatalf("expected AcceptLanguage and Locale captured, got %+v", gotSecure)
	}

	var gotLocal RequestMeta
	mwHTTP := CaptureRequestMeta(nil, "http://localhost:8080")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotLocal = MetaFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))
	reqLocal := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/auth/login", nil)
	reqLocal.RemoteAddr = "127.0.0.1:45678"
	mwHTTP.ServeHTTP(httptest.NewRecorder(), reqLocal)
	if gotLocal.IsSecure {
		t.Fatalf("expected meta.IsSecure=false for http://localhost:8080 dev mode")
	}
}

func TestSharedAPIHelpers_SDKPrincipalSpaceResolutionAndPolicy(t *testing.T) {
	// 1. CurrentSDKPrincipal without & with principal (defensive copies).
	if empty := CurrentSDKPrincipal(context.Background()); empty.UserID != "" || empty.OrgID != "" {
		t.Fatalf("expected zero extsdk.Principal without auth context, got %+v", empty)
	}
	origScopes := []string{"kb:read"}
	ctx := auth.WithPrincipal(context.Background(), auth.Principal{
		User:   auth.User{ID: "u-1", Role: auth.RoleFDE, Status: auth.StatusActive},
		Org:    auth.Organization{ID: "org-1"},
		Scopes: origScopes,
		Attrs:  map[string]any{"dept": "sales"},
	})
	sdkP := CurrentSDKPrincipal(ctx)
	if sdkP.UserID != "u-1" || sdkP.OrgID != "org-1" || sdkP.Role != auth.RoleFDE || len(sdkP.Scopes) != 1 || sdkP.Attrs["dept"] != "sales" {
		t.Fatalf("unexpected CurrentSDKPrincipal: %+v", sdkP)
	}
	sdkP.Scopes[0] = "mutated"
	if origScopes[0] != "kb:read" {
		t.Fatalf("CurrentSDKPrincipal must defensively copy Scopes")
	}

	// 2. ResolveAuthorizedSpace handles nil store and delegates to CheckSpaceSlugPermission.
	if _, err := ResolveAuthorizedSpace(context.Background(), nil, nil, "demo", auth.PermRead); err == nil {
		t.Fatal("expected 503 error when store is nil")
	}
	store := &fakeBasicStore{
		spaces: []storage.Space{
			{ID: "sp-1", OrgID: DefaultOrgID, Slug: "demo", Name: "Demo"},
			{ID: "sp-2", OrgID: DefaultOrgID, Slug: "ops", Name: "Ops"},
		},
	}
	sp, err := ResolveAuthorizedSpace(context.Background(), nil, store, "demo", auth.PermRead)
	if err != nil || sp.ID != "sp-1" {
		t.Fatalf("ResolveAuthorizedSpace(demo) = %+v, %v", sp, err)
	}

	// 3. ResolveAuthorizedSpaceIDs resolves explicit slug/ID or all accessible spaces.
	ids, err := ResolveAuthorizedSpaceIDs(context.Background(), nil, store, "", "demo", auth.PermRead)
	if err != nil || len(ids) != 1 || ids[0] != "sp-1" {
		t.Fatalf("ResolveAuthorizedSpaceIDs(slug=demo) = %v, %v", ids, err)
	}
	allIDs, err := ResolveAuthorizedSpaceIDs(context.Background(), nil, store, "", "", auth.PermRead)
	if err != nil || len(allIDs) != 2 {
		t.Fatalf("ResolveAuthorizedSpaceIDs(all) = %v, %v", allIDs, err)
	}
	if _, err := ResolveAuthorizedSpaceIDs(context.Background(), nil, store, "", "missing", auth.PermRead); err == nil {
		t.Fatal("expected error for missing space slug")
	}

	// 4. ResolveSpaceAccessFilter handles no-auth, unauthenticated, inactive, admin, and nil-store paths.
	if restrict, allowed, err := ResolveSpaceAccessFilter(context.Background(), nil, store); err != nil || restrict || allowed != nil {
		t.Fatalf("no-auth ResolveSpaceAccessFilter = (%v, %v, %v)", restrict, allowed, err)
	}
	dummyAuth := &auth.Service{}
	if restrict, _, err := ResolveSpaceAccessFilter(context.Background(), dummyAuth, store); err == nil || !restrict {
		t.Fatalf("unauthenticated ResolveSpaceAccessFilter expected 401, got (%v, %v)", restrict, err)
	}
	inactiveCtx := auth.WithPrincipal(context.Background(), auth.Principal{
		User: auth.User{ID: "u-disabled", Role: auth.RoleMember, Status: auth.StatusDisabled},
	})
	if restrict, allowed, err := ResolveSpaceAccessFilter(inactiveCtx, dummyAuth, store); err != nil || !restrict || len(allowed) != 0 {
		t.Fatalf("inactive ResolveSpaceAccessFilter = (%v, %v, %v)", restrict, allowed, err)
	}
	adminCtx := auth.WithPrincipal(context.Background(), auth.Principal{
		User: auth.User{ID: "u-admin", Role: auth.RoleAdmin, Status: auth.StatusActive},
	})
	if restrict, allowed, err := ResolveSpaceAccessFilter(adminCtx, dummyAuth, store); err != nil || restrict || allowed != nil {
		t.Fatalf("admin ResolveSpaceAccessFilter = (%v, %v, %v)", restrict, allowed, err)
	}
	memberCtx := auth.WithPrincipal(context.Background(), auth.Principal{
		User: auth.User{ID: "u-mem", Role: auth.RoleMember, Status: auth.StatusActive},
	})
	if restrict, allowed, err := ResolveSpaceAccessFilter(memberCtx, dummyAuth, nil); err != nil || !restrict || len(allowed) != 0 {
		t.Fatalf("nil-store member ResolveSpaceAccessFilter = (%v, %v, %v)", restrict, allowed, err)
	}

	// 5. ResolveSpaceModelPolicy defaults to "any" when empty or unconfigured.
	if got := ResolveSpaceModelPolicy(context.Background(), nil, nil, ""); got != "any" {
		t.Fatalf("ResolveSpaceModelPolicy(empty) = %q, want any", got)
	}
	if got := ResolveSpaceModelPolicy(context.Background(), nil, store, "sp-1"); got != "any" {
		t.Fatalf("ResolveSpaceModelPolicy(basicStore) = %q, want any", got)
	}
	var _ = extsdk.Principal{}
}
