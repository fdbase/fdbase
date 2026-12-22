package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type principalContextKey struct{}

// WithPrincipal attaches an authenticated Principal to ctx.
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, principalContextKey{}, p)
}

// PrincipalFromContext retrieves the authenticated Principal from ctx.
func PrincipalFromContext(ctx context.Context) (Principal, bool) {
	if ctx == nil {
		return Principal{}, false
	}
	p, ok := ctx.Value(principalContextKey{}).(Principal)
	return p, ok
}

// SetSessionCookie writes the HttpOnly fdbase_session cookie with adaptive Secure flag
// (true when served over TLS or behind X-Forwarded-Proto: https; false for LAN HTTP).
func SetSessionCookie(w http.ResponseWriter, r *http.Request, rawToken string, expiresAt time.Time) {
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 0 {
		maxAge = 0
	}
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    rawToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   IsRequestSecure(r),
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	})
}

// ClearSessionCookie expires both fdbase_session and legacy fdbox_session cookies on the client.
func ClearSessionCookie(w http.ResponseWriter, r *http.Request) {
	for _, name := range []string{SessionCookieName, LegacySessionCookieName} {
		http.SetCookie(w, &http.Cookie{
			Name:     name,
			Value:    "",
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
			Secure:   IsRequestSecure(r),
			Expires:  time.Unix(0, 0).UTC(),
			MaxAge:   -1,
		})
	}
}

// IsRequestSecure returns true when the request arrived over TLS or via a reverse proxy
// setting X-Forwarded-Proto: https.
func IsRequestSecure(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	xfp := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if xfp != "" {
		first := strings.TrimSpace(strings.Split(xfp, ",")[0])
		if strings.EqualFold(first, "https") {
			return true
		}
	}
	return false
}

// IsStateChangingMethod returns true for HTTP methods that mutate state and require
// same-origin CSRF protection when authenticated via browser cookies.
func IsStateChangingMethod(method string) bool {
	switch strings.ToUpper(method) {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

// VerifySameOriginCSRF checks that a state-changing request carries an Origin or Referer
// matching either the request Host (with effective scheme) or the configured publicURL.
func VerifySameOriginCSRF(r *http.Request, publicURL string) error {
	if r == nil || !IsStateChangingMethod(r.Method) {
		return nil
	}

	originHeader := strings.TrimSpace(r.Header.Get("Origin"))
	var candidateRaw string
	if originHeader != "" {
		if strings.EqualFold(originHeader, "null") {
			return ErrCSRFMismatch
		}
		candidateRaw = originHeader
	} else {
		candidateRaw = strings.TrimSpace(r.Header.Get("Referer"))
	}
	if candidateRaw == "" {
		return ErrCSRFMismatch
	}

	candURL, err := url.Parse(candidateRaw)
	if err != nil || candURL.Host == "" || (candURL.Scheme != "http" && candURL.Scheme != "https") {
		return ErrCSRFMismatch
	}
	candScheme := strings.ToLower(candURL.Scheme)
	candHost := normalizeOriginHost(candScheme, candURL.Host)

	// Match 1: request's own effective scheme + Host.
	if reqHost := strings.TrimSpace(r.Host); reqHost != "" {
		reqScheme := "http"
		if IsRequestSecure(r) {
			reqScheme = "https"
		}
		if candScheme == reqScheme && candHost == normalizeOriginHost(reqScheme, reqHost) {
			return nil
		}
	}

	// Match 2: configured FDBASE_PUBLIC_URL origin.
	if pub := strings.TrimSpace(publicURL); pub != "" {
		if pubURL, err := url.Parse(pub); err == nil && pubURL.Host != "" && (pubURL.Scheme == "http" || pubURL.Scheme == "https") {
			pubScheme := strings.ToLower(pubURL.Scheme)
			if candScheme == pubScheme && candHost == normalizeOriginHost(pubScheme, pubURL.Host) {
				return nil
			}
		}
	}

	return ErrCSRFMismatch
}

// IsMustChangePasswordAllowedPath returns true for endpoints an authenticated user with
// must_change_password=true is still permitted to call while completing their password update.
func IsMustChangePasswordAllowedPath(path string) bool {
	switch path {
	case "/api/v1/auth/me",
		"/api/v1/auth/password",
		"/api/v1/auth/logout",
		"/api/v1/capabilities",
		"/api/v1/setup/status":
		return true
	default:
		return false
	}
}

// RequireAuth enforces authentication via either:
//  1. Authorization: Bearer fdb_... (API token; exempt from cookie CSRF), or
//  2. HttpOnly fdbase_session cookie (enforces same-origin CSRF on POST/PUT/PATCH/DELETE).
//
// When principal.User.MustChangePassword is true, all /api/v1/* endpoints except the password
// change allowlist are rejected with HTTP 403 (error: "password_change_required").
func RequireAuth(svc *Service, publicURL string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			principal, statusCode, errCode, errMsg := authenticateRequest(svc, r, publicURL)
			if statusCode != 0 {
				writeAuthError(w, statusCode, errCode, errMsg)
				return
			}
			if principal.User.MustChangePassword &&
				strings.HasPrefix(r.URL.Path, "/api/v1/") &&
				!IsMustChangePasswordAllowedPath(r.URL.Path) {
				writeAuthError(w, http.StatusForbidden, "password_change_required", "password change required before accessing this endpoint")
				return
			}
			next.ServeHTTP(w, r.WithContext(WithPrincipal(r.Context(), principal)))
		})
	}
}

// OptionalAuth attempts to authenticate the request and attach Principal to context when
// credentials are present, but lets unauthenticated requests proceed without error.
// Invalid bearer tokens or failing CSRF checks on authenticated mutations still return 401/403.
func OptionalAuth(svc *Service, publicURL string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if svc == nil || !hasAuthCredential(r) {
				next.ServeHTTP(w, r)
				return
			}
			principal, statusCode, errCode, errMsg := authenticateRequest(svc, r, publicURL)
			if statusCode != 0 {
				writeAuthError(w, statusCode, errCode, errMsg)
				return
			}
			next.ServeHTTP(w, r.WithContext(WithPrincipal(r.Context(), principal)))
		})
	}
}

// RequireRole verifies that the authenticated Principal in ctx holds one of the allowed roles.
func RequireRole(roles ...string) func(http.Handler) http.Handler {
	allowed := make(map[string]struct{}, len(roles))
	for _, role := range roles {
		if r := strings.ToLower(strings.TrimSpace(role)); r != "" {
			allowed[r] = struct{}{}
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, ok := PrincipalFromContext(r.Context())
			if !ok {
				writeAuthError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
				return
			}
			if _, ok := allowed[strings.ToLower(p.User.Role)]; !ok {
				writeAuthError(w, http.StatusForbidden, "forbidden", "insufficient role permissions")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// ExtractBearerToken returns the token after "Bearer " in the Authorization header, if present.
func ExtractBearerToken(r *http.Request) (string, bool) {
	if r == nil {
		return "", false
	}
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authHeader) < 7 || !strings.EqualFold(authHeader[:7], "Bearer ") {
		return "", false
	}
	token := strings.TrimSpace(authHeader[7:])
	if token == "" {
		return "", false
	}
	return token, true
}

func hasAuthCredential(r *http.Request) bool {
	if _, ok := ExtractBearerToken(r); ok {
		return true
	}
	if c, err := r.Cookie(SessionCookieName); err == nil && strings.TrimSpace(c.Value) != "" {
		return true
	}
	return false
}

func authenticateRequest(svc *Service, r *http.Request, publicURL string) (Principal, int, string, string) {
	if svc == nil {
		return Principal{}, http.StatusUnauthorized, "unauthorized", "authentication service unavailable"
	}

	// Path 1: Authorization: Bearer fdb_... (takes precedence; never silently falls back to cookie).
	if bearer, ok := ExtractBearerToken(r); ok {
		principal, err := svc.AuthenticateAPIToken(r.Context(), bearer)
		if err != nil {
			if errors.Is(err, ErrUserDisabled) {
				return Principal{}, http.StatusUnauthorized, "user_disabled", "account disabled"
			}
			return Principal{}, http.StatusUnauthorized, "unauthorized", "invalid or expired api token"
		}
		return principal, 0, "", ""
	}

	// Path 2: HttpOnly fdbase_session cookie (falling back to legacy fdbox_session during upgrades).
	cookie, err := r.Cookie(SessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		cookie, err = r.Cookie(LegacySessionCookieName)
	}
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return Principal{}, http.StatusUnauthorized, "unauthorized", "authentication required"
	}

	if IsStateChangingMethod(r.Method) {
		if csrfErr := VerifySameOriginCSRF(r, publicURL); csrfErr != nil {
			return Principal{}, http.StatusForbidden, "csrf_forbidden", "cross-origin state-changing request rejected"
		}
	}

	principal, err := svc.AuthenticateSession(r.Context(), cookie.Value)
	if err != nil {
		if errors.Is(err, ErrUserDisabled) {
			return Principal{}, http.StatusUnauthorized, "user_disabled", "account disabled"
		}
		return Principal{}, http.StatusUnauthorized, "unauthorized", "invalid or expired session"
	}
	return principal, 0, "", ""
}

func normalizeOriginHost(scheme, hostport string) string {
	h := strings.ToLower(strings.TrimSpace(hostport))
	host, port, err := net.SplitHostPort(h)
	if err != nil {
		// No explicit port; strip optional brackets around bare IPv6.
		return strings.Trim(h, "[]")
	}
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		return host
	}
	if strings.Contains(host, ":") {
		return "[" + host + "]:" + port
	}
	return host + ":" + port
}

func writeAuthError(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":  code,
		"detail": detail,
	})
}
