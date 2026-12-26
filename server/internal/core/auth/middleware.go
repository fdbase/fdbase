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
// (true when served over TLS or behind a trusted proxy setting X-Forwarded-Proto: https; false for LAN HTTP).
func SetSessionCookie(w http.ResponseWriter, r *http.Request, rawToken string, expiresAt time.Time, trustedProxies ...string) {
	SetSessionCookieWithPublicURL(w, r, rawToken, expiresAt, "", trustedProxies...)
}

// SetSessionCookieWithPublicURL writes the HttpOnly fdbase_session cookie with adaptive Secure flag
// (true when served over TLS, behind a trusted proxy setting X-Forwarded-Proto: https,
// or when publicURL is configured with an https:// origin; false for plain HTTP local dev).
func SetSessionCookieWithPublicURL(w http.ResponseWriter, r *http.Request, rawToken string, expiresAt time.Time, publicURL string, trustedProxies ...string) {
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
		Secure:   IsRequestSecureWithPublicURL(r, publicURL, trustedProxies...),
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	})
}

// ClearSessionCookie expires the fdbase_session cookie on the client.
func ClearSessionCookie(w http.ResponseWriter, r *http.Request, trustedProxies ...string) {
	ClearSessionCookieWithPublicURL(w, r, "", trustedProxies...)
}

// ClearSessionCookieWithPublicURL expires the fdbase_session cookie on the client,
// matching the Secure attribute derived from TLS, trusted reverse proxies, or an https:// publicURL.
func ClearSessionCookieWithPublicURL(w http.ResponseWriter, r *http.Request, publicURL string, trustedProxies ...string) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   IsRequestSecureWithPublicURL(r, publicURL, trustedProxies...),
		Expires:  time.Unix(0, 0).UTC(),
		MaxAge:   -1,
	})
}

// IsHTTPSPublicURL returns true when publicURL parses cleanly as a valid https:// origin.
func IsHTTPSPublicURL(publicURL string) bool {
	pub := parsePublicOrigin(publicURL)
	return pub.valid && pub.scheme == "https"
}

// IsRequestSecure returns true when the request arrived over TLS or via a trusted reverse proxy
// setting X-Forwarded-Proto: https. Untrusted X-Forwarded-Proto headers are ignored.
func IsRequestSecure(r *http.Request, trustedProxies ...string) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	if !IsTrustedProxyRequest(r, trustedProxies) {
		return false
	}
	return isForwardedHTTPS(r)
}

// IsRequestSecureWithPublicURL returns true when r is directly TLS, arrived via a trusted reverse
// proxy setting X-Forwarded-Proto: https, or the deployment's canonical FDBASE_PUBLIC_URL is https://.
// When publicURL is empty or http:// (such as http://localhost:8080), untrusted X-Forwarded-Proto
// headers remain ignored.
func IsRequestSecureWithPublicURL(r *http.Request, publicURL string, trustedProxies ...string) bool {
	if r == nil {
		return false
	}
	if IsRequestSecure(r, trustedProxies...) {
		return true
	}
	return IsHTTPSPublicURL(publicURL)
}

func isForwardedHTTPS(r *http.Request) bool {
	xfp := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if xfp == "" {
		return false
	}
	if first, _, ok := strings.Cut(xfp, ","); ok {
		xfp = strings.TrimSpace(first)
	}
	return strings.EqualFold(xfp, "https")
}

// IsStateChangingMethod returns true for HTTP methods that mutate state and require
// same-origin CSRF protection when authenticated via browser cookies.
func IsStateChangingMethod(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	switch strings.ToUpper(method) {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

type parsedPublicOrigin struct {
	valid  bool
	scheme string
	host   string
}

func parsePublicOrigin(publicURL string) parsedPublicOrigin {
	pub := strings.TrimSpace(publicURL)
	if pub == "" {
		return parsedPublicOrigin{}
	}
	pubURL, err := url.Parse(pub)
	if err != nil || pubURL.Host == "" || (pubURL.Scheme != "http" && pubURL.Scheme != "https") {
		return parsedPublicOrigin{}
	}
	pubScheme := strings.ToLower(pubURL.Scheme)
	return parsedPublicOrigin{
		valid:  true,
		scheme: pubScheme,
		host:   normalizeOriginHost(pubScheme, pubURL.Host),
	}
}

// VerifySameOriginCSRF checks that a state-changing request carries an Origin or Referer
// matching either the request Host (with effective scheme) or the configured publicURL.
func VerifySameOriginCSRF(r *http.Request, publicURL string, trustedProxies ...string) error {
	pub := parsePublicOrigin(publicURL)
	proxies := newTrustedProxyMatcher(trustedProxies)
	return verifySameOriginCSRFCompiled(r, pub, &proxies)
}

func verifySameOriginCSRFCompiled(r *http.Request, pub parsedPublicOrigin, proxies *trustedProxyMatcher) error {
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
		if r.TLS != nil || (proxies.isTrustedRequest(r) && isForwardedHTTPS(r)) {
			reqScheme = "https"
		}
		if candScheme == reqScheme && candHost == normalizeOriginHost(reqScheme, reqHost) {
			return nil
		}
	}

	// Match 2: configured FDBASE_PUBLIC_URL origin.
	if pub.valid && candScheme == pub.scheme && candHost == pub.host {
		return nil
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
//  1. Authorization: Bearer fdb_... (API token; enforces PAT scopes, exempt from cookie CSRF), or
//  2. HttpOnly fdbase_session cookie (enforces same-origin CSRF on POST/PUT/PATCH/DELETE).
//
// When principal.User.MustChangePassword is true, all /api/v1/* endpoints except the password
// change allowlist are rejected with HTTP 403 (error: "password_change_required").
func RequireAuth(svc *Service, publicURL string, trustedProxies ...string) func(http.Handler) http.Handler {
	pub := parsePublicOrigin(publicURL)
	proxies := newTrustedProxyMatcher(trustedProxies)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			principal, statusCode, errCode, errMsg := authenticateRequest(svc, r, pub, &proxies)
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
// Invalid bearer tokens, failing CSRF checks, insufficient PAT scopes, or users with
// must_change_password=true still return 401/403.
func OptionalAuth(svc *Service, publicURL string, trustedProxies ...string) func(http.Handler) http.Handler {
	pub := parsePublicOrigin(publicURL)
	proxies := newTrustedProxyMatcher(trustedProxies)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if svc == nil || !hasAuthCredential(r) {
				next.ServeHTTP(w, r)
				return
			}
			principal, statusCode, errCode, errMsg := authenticateRequest(svc, r, pub, &proxies)
			if statusCode != 0 {
				writeAuthError(w, statusCode, errCode, errMsg)
				return
			}
			if principal.User.MustChangePassword && !IsMustChangePasswordAllowedPath(r.URL.Path) {
				writeAuthError(w, http.StatusForbidden, "password_change_required", "password change required before accessing this endpoint")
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

func checkBearerTokenScope(p Principal, r *http.Request) bool {
	if p.AuthMethod != AuthMethodBearer || r == nil {
		return true
	}
	path := r.URL.Path
	method := r.Method
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions:
	default:
		method = strings.ToUpper(method)
	}

	// Self-inspection & self-revocation are always permitted for any valid Bearer token.
	if (method == http.MethodGet || method == http.MethodHead) && path == "/api/v1/auth/me" {
		return true
	}
	if method == http.MethodDelete && path == "/api/v1/auth/tokens/current" {
		return true
	}

	isDesktop := p.IsDesktopToken()

	// Minting Web Session Tickets via Bearer strictly requires a scoped fdb_dt_ Desktop Bearer Token.
	if path == "/api/v1/auth/web-ticket" {
		return isDesktop && p.HasScope("desktop")
	}

	// Fail closed when a Bearer API token carries zero scopes.
	if len(p.Scopes) == 0 {
		return false
	}

	isWrite := IsStateChangingMethod(method)
	reqDomains, isExtRoute, isCASRoute, reqExtSlug := classifyBearerRequestTarget(path)

	var hasRead, hasWrite, hasCLI, hasMCP, hasDesktop, hasSystemGW bool
	var domainAllowed, extAllowed, casAllowed bool

	for _, rawScope := range p.Scopes {
		s := strings.TrimSpace(rawScope)
		switch s {
		case "*":
			return true
		case "read":
			hasRead = true
		case "write":
			hasWrite = true
		case "cli":
			hasCLI = true
		case "mcp":
			hasMCP = true
		case "desktop":
			hasDesktop = true
		case "system:gateway":
			hasSystemGW = true
		case "ext:manage":
			if isExtRoute {
				extAllowed = true
			}
		case "blob:cas_read":
			if isCASRoute && !isWrite {
				casAllowed = true
			}
		case "blob:cas_write":
			if isCASRoute && (method == http.MethodPut || method == http.MethodPost || !isWrite) {
				casAllowed = true
			}
		case "blob:cas_gc":
			if isCASRoute {
				casAllowed = true
			}
		default:
			if strings.HasPrefix(s, "ext:manage:") {
				boundSlug := strings.TrimPrefix(s, "ext:manage:")
				if boundSlug != "" && isExtRoute && (reqExtSlug == boundSlug || path == "/api/v1/ext/wire/ws") {
					extAllowed = true
				}
				continue
			}
			domain, action, ok := strings.Cut(s, ":")
			if !ok {
				continue
			}
			if action == "write" && containsDomain(reqDomains, domain) {
				domainAllowed = true
			} else if action == "read" && !isWrite && containsDomain(reqDomains, domain) {
				domainAllowed = true
			}
		}
	}

	desktopOK := isDesktop && hasDesktop

	// MCP endpoints require "mcp", "cli", or a scoped desktop token.
	if path == "/api/v1/mcp" || strings.HasPrefix(path, "/api/v1/mcp/") {
		return hasMCP || hasCLI || desktopOK
	}
	if isCASRoute && casAllowed {
		return true
	}
	if isExtRoute && extAllowed {
		return true
	}
	if hasSystemGW && containsDomain(reqDomains, "gateway") {
		return true
	}

	// Safe read-only methods (GET, HEAD, OPTIONS).
	if !isWrite {
		return hasRead || hasWrite || hasCLI || desktopOK || domainAllowed
	}

	// State-changing methods (POST, PUT, PATCH, DELETE) require write, cli, desktop, or matching <domain>:write.
	return hasWrite || hasCLI || desktopOK || domainAllowed
}

func containsDomain(domains []string, target string) bool {
	for _, d := range domains {
		if d == target {
			return true
		}
	}
	return false
}

func classifyBearerRequestTarget(path string) (domains []string, isExtRoute bool, isCASRoute bool, extSlug string) {
	if !strings.HasPrefix(path, "/api/v1/") {
		return nil, false, false, ""
	}
	rest := strings.Trim(strings.TrimPrefix(path, "/api/v1/"), "/")
	if rest == "" {
		return nil, false, false, ""
	}
	seg1, tail1, _ := strings.Cut(rest, "/")

	switch seg1 {
	case "ext":
		seg2, tail2, _ := strings.Cut(tail1, "/")
		switch seg2 {
		case "cas":
			return []string{"ext"}, false, true, ""
		case "routes":
			slug, _, _ := strings.Cut(tail2, "/")
			return []string{"ext"}, true, false, slug
		case "wire":
			return []string{"ext"}, true, false, ""
		default:
			return []string{"ext"}, true, false, seg2
		}
	case "extensions":
		seg2, _, _ := strings.Cut(tail1, "/")
		switch seg2 {
		case "", "catalog", "fitout", "install", "packages":
			return []string{"ext"}, true, false, ""
		default:
			return []string{"ext"}, true, false, seg2
		}
	case "spaces":
		if tail1 == "" {
			return []string{"spaces"}, false, false, ""
		}
		_, tail2, hasSub := strings.Cut(tail1, "/")
		if !hasSub || tail2 == "" {
			return []string{"spaces"}, false, false, ""
		}
		subSeg, _, _ := strings.Cut(tail2, "/")
		switch subSeg {
		case "grants":
			return []string{"spaces"}, false, false, ""
		case "files", "vfs", "uploads":
			return []string{"files", "vfs", "kb"}, false, false, ""
		case "kb", "docs", "search", "portal":
			return []string{"kb"}, false, false, ""
		case "git":
			return []string{"gitkb", "kb"}, false, false, ""
		case "tables", "views":
			return []string{"tables"}, false, false, ""
		case "ontology", "objects", "links", "actions":
			return []string{"ontology"}, false, false, ""
		case "workflows":
			return []string{"workflows"}, false, false, ""
		case "approvals":
			return []string{"approvals"}, false, false, ""
		case "conversations", "messages", "runs", "agent":
			return []string{"agent"}, false, false, ""
		case "collab":
			return []string{"collab"}, false, false, ""
		case "devstudio":
			return []string{"devstudio"}, false, false, ""
		default:
			return []string{"spaces"}, false, false, ""
		}
	case "kb", "search":
		return []string{"kb"}, false, false, ""
	case "files", "vfs", "uploads":
		return []string{"files", "vfs", "kb"}, false, false, ""
	case "git":
		return []string{"gitkb", "kb"}, false, false, ""
	case "tables":
		return []string{"tables"}, false, false, ""
	case "ontology":
		return []string{"ontology"}, false, false, ""
	case "workflows":
		return []string{"workflows"}, false, false, ""
	case "approvals":
		return []string{"approvals"}, false, false, ""
	case "gateway":
		return []string{"gateway"}, false, false, ""
	case "channels":
		return []string{"channels"}, false, false, ""
	case "connectors":
		return []string{"connectors"}, false, false, ""
	case "conversations", "agent", "skills":
		return []string{"agent"}, false, false, ""
	case "collab":
		return []string{"collab"}, false, false, ""
	case "devstudio":
		return []string{"devstudio"}, false, false, ""
	case "ops", "dashboard", "gdpr", "system":
		return []string{"ops"}, false, false, ""
	case "users":
		return []string{"users"}, false, false, ""
	case "compute", "nodes":
		return []string{"compute"}, false, false, ""
	default:
		return []string{seg1}, false, false, ""
	}
}

func authenticateRequest(svc *Service, r *http.Request, pub parsedPublicOrigin, proxies *trustedProxyMatcher) (Principal, int, string, string) {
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
		if !checkBearerTokenScope(principal, r) {
			return Principal{}, http.StatusForbidden, "insufficient_scope", "api token scope does not permit this operation"
		}
		return principal, 0, "", ""
	}

	// Path 2: HttpOnly fdbase_session cookie.
	cookie, err := r.Cookie(SessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return Principal{}, http.StatusUnauthorized, "unauthorized", "authentication required"
	}

	if IsStateChangingMethod(r.Method) {
		if csrfErr := verifySameOriginCSRFCompiled(r, pub, proxies); csrfErr != nil {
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

type authErrorBody struct {
	Error  string `json:"error"`
	Detail string `json:"detail"`
}

func writeAuthError(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(authErrorBody{
		Error:  code,
		Detail: detail,
	})
}
