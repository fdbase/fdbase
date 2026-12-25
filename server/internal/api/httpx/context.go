package httpx

import (
	"context"
	"crypto/subtle"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const DefaultOrgID = "00000000-0000-0000-0000-000000000010"

// StreamingMounter registers timeout-free, uncompressed HTTP routes wrapped with auth when enabled.
type StreamingMounter func(method, pattern string, handler http.HandlerFunc)

// RouteRegistrar is implemented by each domain HTTP adapter under internal/api/*.
type RouteRegistrar interface {
	RegisterHuma(api huma.API)
	RegisterRaw(r chi.Router, mountStreaming StreamingMounter)
}

// PublicRoute declares an HTTP method + exact path that a mounted plugin registrar
// exposes without standard user-session authentication (or with ComputeNode bearer token auth).
type PublicRoute struct {
	Method           string
	Path             string
	RequireNodeToken bool
}

// PublicRouteDeclarer is optionally implemented by RouteRegistrar adapters to declare
// plugin-owned public or node-token-authenticated paths without hardcoding L3 routes in Layer 1.
type PublicRouteDeclarer interface {
	PublicRoutes() []PublicRoute
}

// HumaOnlyRegistrar wraps a function that only registers Huma routes.
type HumaOnlyRegistrar func(api huma.API)

func (f HumaOnlyRegistrar) RegisterHuma(api huma.API) {
	if f != nil {
		f(api)
	}
}

func (f HumaOnlyRegistrar) RegisterRaw(chi.Router, StreamingMounter) {}

// RequestMeta captures transport-level request metadata extracted by router middleware.
type RequestMeta struct {
	IsSecure       bool
	ClientIP       string
	UserAgent      string
	AcceptLanguage string
	Locale         string
	SessionCookie  string
	BearerToken    string
	Origin         string
}

type requestMetaKey struct{}

func parseCanonicalPublicURL(publicURL string) string {
	if base := strings.TrimRight(strings.TrimSpace(publicURL), "/"); base != "" {
		if u, err := url.Parse(base); err == nil && u.Host != "" && (u.Scheme == "http" || u.Scheme == "https") {
			return base
		}
	}
	return ""
}

// CaptureRequestMeta stores RequestMeta on every incoming request context.
func CaptureRequestMeta(trustedProxies []string, publicURL string) func(http.Handler) http.Handler {
	staticOrigin := parseCanonicalPublicURL(publicURL)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var cookieVal string
			if c, err := r.Cookie(auth.SessionCookieName); err == nil {
				cookieVal = strings.TrimSpace(c.Value)
			}
			isSecure := auth.IsRequestSecureWithPublicURL(r, publicURL, trustedProxies...)
			origin := staticOrigin
			if origin == "" {
				origin = resolveOriginFromRequest(r, isSecure, trustedProxies)
			}
			meta := RequestMeta{
				IsSecure:       isSecure,
				ClientIP:       auth.TrustedClientIP(r, trustedProxies),
				UserAgent:      r.UserAgent(),
				AcceptLanguage: strings.TrimSpace(r.Header.Get("Accept-Language")),
				Locale:         strings.TrimSpace(r.Header.Get("X-FDBase-Locale")),
				SessionCookie:  cookieVal,
				BearerToken:    ExtractBearerToken(r),
				Origin:         origin,
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestMetaKey{}, meta)))
		})
	}
}

func MetaFromContext(ctx context.Context) RequestMeta {
	if ctx == nil {
		return RequestMeta{}
	}
	m, _ := ctx.Value(requestMetaKey{}).(RequestMeta)
	return m
}

func ResolveCanonicalOrigin(r *http.Request, publicURL string, trustedProxies ...string) string {
	if base := parseCanonicalPublicURL(publicURL); base != "" {
		return base
	}
	isSecure := r != nil && auth.IsRequestSecure(r, trustedProxies...)
	return resolveOriginFromRequest(r, isSecure, trustedProxies)
}

func resolveOriginFromRequest(r *http.Request, isSecure bool, trustedProxies []string) string {
	if r != nil {
		host := strings.TrimSpace(r.Host)
		if auth.IsTrustedProxyRequest(r, trustedProxies) {
			if xfh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); xfh != "" {
				first := xfh
				if comma := strings.IndexByte(xfh, ','); comma >= 0 {
					first = xfh[:comma]
				}
				first = strings.TrimSpace(first)
				if first != "" && !strings.ContainsAny(first, " \t\r\n/\\@") {
					host = first
				}
			}
		}
		if host != "" {
			scheme := "http"
			if isSecure {
				scheme = "https"
			}
			return scheme + "://" + host
		}
	}
	return "http://localhost:8080"
}

func ExtractBearerToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	raw := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(raw) >= 7 && strings.EqualFold(raw[:7], "Bearer ") {
		return strings.TrimSpace(raw[7:])
	}
	return ""
}

func ExtractClientIP(r *http.Request) string {
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return host
}

func BuildSessionCookieHeader(rawToken string, expiresAt time.Time, isSecure bool) string {
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 0 {
		maxAge = 0
	}
	return (&http.Cookie{
		Name:     auth.SessionCookieName,
		Value:    rawToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isSecure,
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	}).String()
}

func BuildClearSessionCookieHeader(isSecure bool) string {
	return (&http.Cookie{
		Name:     auth.SessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isSecure,
		Expires:  time.Unix(0, 0).UTC(),
		MaxAge:   -1,
	}).String()
}

func CurrentOrgID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return p.Org.ID
	}
	return DefaultOrgID
}

func CurrentUserID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.ID) != "" {
		return p.User.ID
	}
	return ""
}

// IsAdminRole reports whether role is owner or admin.
func IsAdminRole(role string) bool {
	return role == auth.RoleOwner || role == auth.RoleAdmin
}

// IsAdminOrOwner reports whether the caller in ctx holds owner/admin privileges
// (or authSvc is nil in local no-auth mode).
func IsAdminOrOwner(ctx context.Context, authSvc *auth.Service) bool {
	if authSvc == nil {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	return ok && IsAdminRole(p.User.Role)
}

func CanViewSensitiveColumns(ctx context.Context, authSvc *auth.Service) bool {
	return IsAdminOrOwner(ctx, authSvc)
}

// IsSystemUninitialized reports whether authSvc is enabled and cold-start setup has not finished yet.
func IsSystemUninitialized(ctx context.Context, authSvc *auth.Service) bool {
	if authSvc == nil {
		return false
	}
	st, err := authSvc.SetupStatus(ctx)
	return err == nil && !st.Initialized
}

// CheckSetupToken verifies provided against expected using constant-time comparison
// when expected is non-empty.
func CheckSetupToken(provided, expected string) error {
	exp := strings.TrimSpace(expected)
	if exp == "" {
		return nil
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(provided)), []byte(exp)) != 1 {
		return NewCodedError(http.StatusForbidden, "FORBIDDEN", "valid setup token required")
	}
	return nil
}

// CheckSpaceSlugPermission resolves a space by slug in the current org and enforces requiredPerm.
func CheckSpaceSlugPermission(ctx context.Context, authSvc *auth.Service, store storage.Store, slug, requiredPerm string) (storage.Space, error) {
	sp, err := store.GetSpaceBySlug(ctx, CurrentOrgID(ctx), slug)
	if err != nil {
		return storage.Space{}, MapErr(err)
	}
	if err := CheckSpacePermission(ctx, authSvc, sp.ID, requiredPerm); err != nil {
		return storage.Space{}, err
	}
	return sp, nil
}

// DefaultDays returns days when > 0, otherwise fallback.
func DefaultDays(days, fallback int) int {
	if days <= 0 {
		return fallback
	}
	return days
}

const (
	// ActorTypeUser identifies an interactive/authenticated human user actor.
	ActorTypeUser = "user"
	// DefaultLocalActorID is the fallback actor ID when authentication is disabled (local dev).
	DefaultLocalActorID = "local-dev"
)

// Actor is a neutral Layer 1/2 identity descriptor for mutation and audit operations,
// decoupled from Layer 3 business module types.
type Actor struct {
	Type string
	ID   string
}

// CurrentActor returns the current authenticated user actor from ctx,
// falling back to a local-dev user actor when no principal is attached.
func CurrentActor(ctx context.Context) Actor {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return Actor{
			Type: ActorTypeUser,
			ID:   p.User.ID,
		}
	}
	return Actor{
		Type: ActorTypeUser,
		ID:   DefaultLocalActorID,
	}
}

func RequireAdminOrOwner(ctx context.Context, authSvc *auth.Service) (auth.Principal, error) {
	if authSvc == nil {
		return auth.Principal{
			Org:  auth.Organization{ID: DefaultOrgID},
			User: auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: DefaultOrgID},
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
		return auth.Principal{}, NewCodedError(http.StatusForbidden, "FORBIDDEN", "owner or admin role required")
	}
	return p, nil
}

func RequireSessionCookie(ctx context.Context, authSvc *auth.Service) (auth.Principal, error) {
	if authSvc == nil {
		return auth.Principal{
			Org:        auth.Organization{ID: DefaultOrgID},
			User:       auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: DefaultOrgID},
			AuthMethod: auth.AuthMethodCookie,
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.AuthMethod != auth.AuthMethodCookie {
		return auth.Principal{}, NewCodedError(http.StatusForbidden, "FORBIDDEN", "interactive session cookie required for this endpoint")
	}
	return p, nil
}

func CheckSpacePermission(ctx context.Context, authSvc *auth.Service, spaceID, requiredPerm string) error {
	if authSvc == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	allowed, err := authSvc.CanAccessSpace(ctx, p.User, spaceID, requiredPerm)
	if err != nil {
		return MapErr(err)
	}
	if !allowed {
		return NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient space permission")
	}
	return nil
}

func ResolveSpaceID(ctx context.Context, store storage.Store, spaceID, spaceSlug string) (string, error) {
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	if spaceID != "" {
		return spaceID, nil
	}
	if spaceSlug != "" && store != nil {
		sp, err := store.GetSpaceBySlug(ctx, CurrentOrgID(ctx), spaceSlug)
		if err != nil {
			return "", err
		}
		return sp.ID, nil
	}
	return "", nil
}

func ListAccessibleSpaces(ctx context.Context, authSvc *auth.Service, store storage.Store, requiredPerm string) ([]storage.Space, error) {
	if authSvc == nil {
		if store == nil {
			return []storage.Space{}, nil
		}
		return store.ListSpaces(ctx)
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return nil, NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return []storage.Space{}, nil
	}
	requiredRank := auth.PermissionRank(strings.ToLower(strings.TrimSpace(requiredPerm)))
	if requiredRank == 0 {
		requiredRank = auth.PermissionRank(auth.PermRead)
	}

	if ext, ok := store.(storage.ExtendedStore); ok {
		isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		out, err := ext.ListAccessibleSpaces(ctx, p.Org.ID, p.User.ID, p.User.DepartmentID, isAdmin, requiredRank)
		if err != nil {
			return nil, MapErr(err)
		}
		return out, nil
	}

	if store == nil {
		return []storage.Space{}, nil
	}
	spList, err := store.ListSpaces(ctx)
	if err != nil {
		return nil, MapErr(err)
	}
	out := make([]storage.Space, 0, len(spList))
	for _, sp := range spList {
		if sp.OrgID != "" && sp.OrgID != p.Org.ID {
			continue
		}
		if err := CheckSpacePermission(ctx, authSvc, sp.ID, requiredPerm); err == nil {
			out = append(out, sp)
		}
	}
	return out, nil
}

func RequireMemberOrWriteAccess(ctx context.Context, authSvc *auth.Service, store storage.Store) (auth.Principal, error) {
	if authSvc == nil {
		return auth.Principal{
			Org:  auth.Organization{ID: DefaultOrgID},
			User: auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: DefaultOrgID},
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return auth.Principal{}, NewCodedError(http.StatusForbidden, "AUTH_USER_DISABLED", "inactive user account")
	}
	switch p.User.Role {
	case auth.RoleOwner, auth.RoleAdmin, auth.RoleFDE:
		return p, nil
	case auth.RoleMember:
		writable, err := ListAccessibleSpaces(ctx, authSvc, store, auth.PermWrite)
		if err != nil {
			return auth.Principal{}, err
		}
		for _, sp := range writable {
			if sp.Kind != "personal" {
				return p, nil
			}
		}
		return auth.Principal{}, NewCodedError(http.StatusForbidden, "FORBIDDEN", "shared space write permission or admin/fde role required")
	default:
		return auth.Principal{}, NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient role permission")
	}
}

func ResolveCallerSpacePerm(ctx context.Context, authSvc *auth.Service, spaceID string) (userID, userRole, spacePerm string, err error) {
	if authSvc == nil {
		return "local-dev", auth.RoleOwner, auth.PermAdmin, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return "", "", "", NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	userID = p.User.ID
	userRole = p.User.Role
	perm, pErr := authSvc.EffectiveSpacePerm(ctx, p.User.ID, spaceID)
	if pErr != nil {
		return "", "", "", MapErr(pErr)
	}
	if perm == "" || perm == auth.PermNone {
		return userID, userRole, "", NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient space permission")
	}
	return userID, userRole, perm, nil
}

// CurrentSDKPrincipal projects the authenticated auth.Principal in ctx (if any) into an
// extsdk.Principal value suitable for passing across extension SDK and module boundaries.
func CurrentSDKPrincipal(ctx context.Context) extsdk.Principal {
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return extsdk.Principal{}
	}
	return extsdk.Principal{
		UserID: p.User.ID,
		OrgID:  p.Org.ID,
		Role:   p.User.Role,
		Scopes: append([]string(nil), p.Scopes...),
		Attrs:  p.CloneAttrs(),
	}
}

// ResolveAuthorizedSpace guards against a nil store, resolves a space by slug in the caller's
// organization, and verifies requiredPerm via CheckSpacePermission.
func ResolveAuthorizedSpace(ctx context.Context, authSvc *auth.Service, store storage.Store, slug, requiredPerm string) (storage.Space, error) {
	if store == nil {
		return storage.Space{}, ErrServiceUnavailable("storage backend")
	}
	return CheckSpaceSlugPermission(ctx, authSvc, store, slug, requiredPerm)
}

// ResolveAuthorizedSpaceIDs resolves either an explicit space (by ID or slug) verified with
// requiredPerm, or all spaces accessible to the caller with requiredPerm when both selectors are empty.
func ResolveAuthorizedSpaceIDs(ctx context.Context, authSvc *auth.Service, store storage.Store, spaceID, spaceSlug, requiredPerm string) ([]string, error) {
	if strings.TrimSpace(spaceID) != "" || strings.TrimSpace(spaceSlug) != "" {
		resolvedID, err := ResolveSpaceID(ctx, store, spaceID, spaceSlug)
		if err != nil {
			return nil, MapErr(err)
		}
		if resolvedID == "" {
			return nil, NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
		}
		if err := CheckSpacePermission(ctx, authSvc, resolvedID, requiredPerm); err != nil {
			return nil, err
		}
		return []string{resolvedID}, nil
	}
	spaces, err := ListAccessibleSpaces(ctx, authSvc, store, requiredPerm)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(spaces))
	for _, sp := range spaces {
		if id := strings.TrimSpace(sp.ID); id != "" {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

// ResolveSpaceAccessFilter reports whether a cross-space listing must be restricted to specific
// readable space IDs for the current caller (admins and no-auth mode return restrict=false).
func ResolveSpaceAccessFilter(ctx context.Context, authSvc *auth.Service, store storage.Store) (bool, []string, error) {
	if authSvc == nil {
		return false, nil, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return true, nil, NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return true, []string{}, nil
	}
	if IsAdminRole(p.User.Role) {
		return false, nil, nil
	}
	if store == nil {
		return true, []string{}, nil
	}
	accessible, err := ListAccessibleSpaces(ctx, authSvc, store, auth.PermRead)
	if err != nil {
		return true, nil, err
	}
	ids := make([]string, 0, len(accessible))
	for _, sp := range accessible {
		if sp.ID != "" {
			ids = append(ids, sp.ID)
		}
	}
	return true, ids, nil
}

// ResolveSpaceModelPolicy resolves the effective model policy ("any" / "local_only") for spaceID
// from gateway settings first, falling back to storage.ExtendedStore and finally SpaceModelPolicyAny.
func ResolveSpaceModelPolicy(ctx context.Context, gw *gateway.Store, store storage.Store, spaceID string) string {
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return drivers.SpaceModelPolicyAny
	}
	if gw != nil {
		if orgID := CurrentOrgID(ctx); orgID != "" {
			if policy, err := gw.SpaceModelPolicy(ctx, orgID, spaceID); err == nil && strings.TrimSpace(policy) != "" {
				return strings.TrimSpace(policy)
			}
		}
	}
	if ext, ok := store.(storage.ExtendedStore); ok {
		if policy, err := ext.GetSpaceModelPolicy(ctx, spaceID); err == nil && strings.TrimSpace(policy) != "" {
			return strings.TrimSpace(policy)
		}
	}
	return drivers.SpaceModelPolicyAny
}

// CheckProjectBridgeReadAccess verifies optional project membership and space ownership through
// the Layer 2 contracts.ProjectsBridge without importing internal/api/projects or internal/modules/projects.
func CheckProjectBridgeReadAccess(ctx context.Context, authSvc *auth.Service, projBridge contracts.ProjectsBridge, projectID, spaceID string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" || projBridge == nil {
		return nil
	}
	proj, err := projBridge.GetProject(ctx, pid)
	if err != nil {
		if strings.Contains(err.Error(), contracts.ErrSynergyNotFound.Error()) {
			return NewCodedError(http.StatusNotFound, "NOT_FOUND", "project not found")
		}
		return MapErr(err)
	}
	if proj == nil {
		return NewCodedError(http.StatusNotFound, "NOT_FOUND", "project not found")
	}
	if spaceID != "" && proj.SpaceID != spaceID {
		return NewCodedError(http.StatusForbidden, "FORBIDDEN", "project does not belong to target space")
	}
	userID, userRole, spacePerm, err := ResolveCallerSpacePerm(ctx, authSvc, proj.SpaceID)
	if err != nil {
		return err
	}
	if authSvc == nil {
		return nil
	}
	allowed, err := projBridge.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
	if err != nil {
		return MapErr(err)
	}
	if !allowed {
		return NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient project permission")
	}
	return nil
}
