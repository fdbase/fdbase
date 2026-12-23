package httpx

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type stubSpaceStore struct {
	space storage.Space
	err   error
}

func (s stubSpaceStore) ListSpaces(context.Context) ([]storage.Space, error) { return nil, nil }
func (s stubSpaceStore) GetSpaceBySlug(context.Context, string, string) (storage.Space, error) {
	return s.space, s.err
}
func (s stubSpaceStore) CreateSpace(context.Context, storage.CreateSpaceInput) (storage.Space, error) {
	return storage.Space{}, nil
}
func (s stubSpaceStore) BackendName() string { return "stub" }

func TestOptimizedHTTPXHelpers(t *testing.T) {
	// IsAdminRole & IsAdminOrOwner.
	if !IsAdminRole(auth.RoleOwner) || !IsAdminRole(auth.RoleAdmin) || IsAdminRole(auth.RoleMember) {
		t.Fatalf("IsAdminRole unexpected result")
	}
	if !IsAdminOrOwner(context.Background(), nil) {
		t.Fatalf("expected IsAdminOrOwner true when authSvc is nil")
	}
	memberCtx := auth.WithPrincipal(context.Background(), auth.Principal{
		User: auth.User{ID: "u1", Role: auth.RoleMember},
	})
	if IsAdminOrOwner(memberCtx, &auth.Service{}) {
		t.Fatalf("expected IsAdminOrOwner false for member")
	}

	// IsSystemUninitialized with nil authSvc.
	if IsSystemUninitialized(context.Background(), nil) {
		t.Fatalf("expected IsSystemUninitialized false when authSvc is nil")
	}

	// CheckSetupToken.
	if err := CheckSetupToken("", ""); err != nil {
		t.Fatalf("empty expected token should pass: %v", err)
	}
	if err := CheckSetupToken("tok-123", "tok-123"); err != nil {
		t.Fatalf("matching token should pass: %v", err)
	}
	if err := CheckSetupToken("wrong", "tok-123"); err == nil {
		t.Fatalf("mismatched token should fail")
	}

	// DefaultDays.
	if DefaultDays(0, 7) != 7 || DefaultDays(-3, 30) != 30 || DefaultDays(14, 7) != 14 {
		t.Fatalf("DefaultDays unexpected result")
	}

	// ErrDatabaseRequired & ErrServiceUnavailable.
	if err := ErrDatabaseRequired("svc"); err == nil || MapErrStatus(err) == 0 {
		t.Fatalf("ErrDatabaseRequired returned invalid error")
	}
	if err := ErrServiceUnavailable("svc"); err == nil {
		t.Fatalf("ErrServiceUnavailable returned nil")
	}

	// CheckSpaceSlugPermission success and not-found.
	sp, err := CheckSpaceSlugPermission(context.Background(), nil, stubSpaceStore{space: storage.Space{ID: "sp-1", Slug: "demo"}}, "demo", auth.PermRead)
	if err != nil || sp.ID != "sp-1" {
		t.Fatalf("CheckSpaceSlugPermission success = (%+v, %v)", sp, err)
	}
	if _, err := CheckSpaceSlugPermission(context.Background(), nil, stubSpaceStore{err: storage.ErrNotFound}, "missing", auth.PermRead); err == nil {
		t.Fatalf("expected CheckSpaceSlugPermission error for missing space")
	}
	if _, err := CheckSpaceSlugPermission(context.Background(), &auth.Service{}, stubSpaceStore{space: storage.Space{ID: "sp-1"}}, "demo", auth.PermRead); err == nil {
		t.Fatalf("expected unauthenticated CheckSpaceSlugPermission to fail")
	}

	// CaptureRequestMeta with dynamic origin from trusted proxy X-Forwarded-Host comma list.
	var captured RequestMeta
	mw := CaptureRequestMeta([]string{"10.0.0.0/8"}, "")
	h := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		captured = MetaFromContext(r.Context())
	}))
	req := httptest.NewRequest(http.MethodGet, "http://internal/api", nil)
	req.RemoteAddr = "10.0.0.5:4321"
	req.Header.Set("X-Forwarded-Host", "app.example.com, proxy.internal")
	req.Header.Set("X-Forwarded-Proto", "https")
	h.ServeHTTP(httptest.NewRecorder(), req)
	if captured.Origin != "https://app.example.com" || !captured.IsSecure {
		t.Fatalf("unexpected captured meta: %+v", captured)
	}

	// Custom error mapper with code-only then status-only.
	unreg := RegisterCodedErrorMapper(func(err error) (int, string) {
		if errors.Is(err, errSentinelCustomOpt) {
			return http.StatusTeapot, "TEAPOT_CODE"
		}
		return 0, ""
	})
	defer unreg()
	if st, cd := mapErrStatusAndCode(errSentinelCustomOpt); st != http.StatusTeapot || cd != "TEAPOT_CODE" {
		t.Fatalf("custom mapper = (%d, %q)", st, cd)
	}

	// ValidateUIEntryURL percent-encoding rejection and allowed origin host match.
	if _, ok := ValidateUIEntryURL("/apps/demo/%2e%2e/secret"); ok {
		t.Fatalf("expected encoded traversal to be rejected")
	}
	if _, ok := ValidateUIEntryURL("/apps/demo/../secret"); ok {
		t.Fatalf("expected dot-dot traversal to be rejected")
	}
	if got, ok := ValidateUIEntryURL("https://Plugin.Example.COM/ui", "https://plugin.example.com"); !ok || got == "" {
		t.Fatalf("expected case-insensitive allowed origin to pass")
	}
	if got := mapStatusToErrCode(http.StatusRequestEntityTooLarge); got != "PAYLOAD_TOO_LARGE" {
		t.Fatalf("expected PAYLOAD_TOO_LARGE, got %q", got)
	}
	if got := mapStatusToErrCode(http.StatusInsufficientStorage); got != "STORAGE_FULL" {
		t.Fatalf("expected STORAGE_FULL, got %q", got)
	}
	if got := mapStatusToErrCode(http.StatusBadGateway); got != "UPSTREAM_UNAVAILABLE" {
		t.Fatalf("expected UPSTREAM_UNAVAILABLE, got %q", got)
	}
}

var errSentinelCustomOpt = errors.New("opt custom sentinel")
