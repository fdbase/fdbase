package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	// Roles (4-tier RBAC locked in ARCHITECTURE.md §3.2 & 0003_kernel_core.sql).
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleFDE    = "fde"
	RoleMember = "member"

	// RoleChannelPublic is the synthetic least-privilege role derived for @Agent
	// tool/ontology invocations inside space-wide public #channels (DECISIONS #20 / L2-06).
	// It is intentionally NOT accepted by ValidRole and can never be persisted to users.role.
	RoleChannelPublic = "channel_public"

	// Space grant permissions (strictly ordered: none(0) < read(1) < write(2) < admin(3)).
	PermNone  = "none"
	PermRead  = "read"
	PermWrite = "write"
	PermAdmin = "admin"

	// Space grant subject types.
	SubjectOrg        = "org"
	SubjectDepartment = "department"
	SubjectUser       = "user"

	// Organization operating modes.
	ModeOPC        = "opc"
	ModeEnterprise = "enterprise"
	// DefaultOrgMode is the unified fallback operating mode across setup, auth, and shell bootstrap.
	DefaultOrgMode = ModeOPC

	// User lifecycle statuses.
	StatusActive   = "active"
	StatusDisabled = "disabled"

	// Auth methods attached to Principal.
	AuthMethodCookie  = "cookie"
	AuthMethodBearer  = "bearer"
	AuthMethodDerived = "derived"

	// SessionCookieName is the HttpOnly session cookie name.
	SessionCookieName = "fdbase_session"

	// APITokenPrefix prefixes all generated personal/service API tokens.
	APITokenPrefix = "fdb_"
	// DesktopTokenPrefix prefixes scoped Desktop Bearer Tokens issued to the native desktop shell/sidecar.
	DesktopTokenPrefix = "fdb_dt_"

	// DefaultDesktopTokenTTL is the default lifetime for scoped Desktop Bearer Tokens.
	DefaultDesktopTokenTTL = 30 * 24 * time.Hour

	// EventTypeAuthRevoked is the CloudEvents v1.0 control event emitted when a user is disabled/revoked.
	EventTypeAuthRevoked = "auth.revoked"
	// EventTypeSpaceGrantsChanged is emitted when space_grants are created, updated, or deleted.
	EventTypeSpaceGrantsChanged = "space_grants.changed"

	// DefaultSessionTTL is the default lifetime for issued auth_sessions tokens.
	DefaultSessionTTL = 7 * 24 * time.Hour

	// MinPasswordLength is the minimum password length enforced for bootstrap and user creation.
	MinPasswordLength = 8
)

var (
	// ErrAlreadyInitialized is returned by Bootstrap when an owner password is already configured (HTTP 410 Gone).
	ErrAlreadyInitialized = errors.New("auth: system already initialized")
	// ErrInvalidCredentials is returned when username or password verification fails (HTTP 401).
	ErrInvalidCredentials = errors.New("auth: invalid credentials")
	// ErrUserDisabled is returned when a disabled user attempts login or presents an existing token (HTTP 401).
	ErrUserDisabled = errors.New("auth: user account is disabled")
	// ErrUnauthorized is returned when authentication is missing, expired, or revoked (HTTP 401).
	ErrUnauthorized = errors.New("auth: unauthorized")
	// ErrForbidden is returned when the authenticated principal lacks required role or space permission (HTTP 403).
	ErrForbidden = errors.New("auth: forbidden")
	// ErrNotFound is returned when a target user, org, space, or token does not exist (HTTP 404).
	ErrNotFound = errors.New("auth: not found")
	// ErrConflict is returned on uniqueness violations such as duplicate username or email (HTTP 409).
	ErrConflict = errors.New("auth: conflict")
	// ErrInvalidInput is returned when request inputs fail validation (HTTP 400).
	ErrInvalidInput = errors.New("auth: invalid input")
	// ErrCSRFMismatch is returned when a state-changing cookie-authenticated request fails same-origin CSRF checks (HTTP 403).
	ErrCSRFMismatch = errors.New("auth: same-origin CSRF verification failed")
	// ErrRateLimited is returned when login or password attempts exceed IP or account throttling limits (HTTP 429).
	ErrRateLimited = errors.New("auth: too many attempts, please retry later")
	// ErrPasswordNotConfigured is returned when an SSO-only account attempts password change without a local password (HTTP 400).
	ErrPasswordNotConfigured = errors.New("auth: local password is not configured for this account")
	// ErrPasswordChangeRequired is returned when an account with must_change_password=true calls restricted APIs (HTTP 403).
	ErrPasswordChangeRequired = errors.New("auth: password change required")
	// ErrPasswordLoginDisabled is returned when password login is disabled for the user's organization (HTTP 403).
	ErrPasswordLoginDisabled = fmt.Errorf("%w: password login is disabled for this organization", ErrForbidden)
	// ErrInvalidChallenge is returned when a one-time auth challenge code is missing, expired, or already consumed (HTTP 401).
	ErrInvalidChallenge = errors.New("auth: invalid or expired challenge code")
	// ErrOrgDowngradeRequiresSingleMember is returned when a multi-member organization (active users > 1)
	// attempts to switch back to personal (opc) mode (HTTP 409).
	ErrOrgDowngradeRequiresSingleMember error = &codedStatusError{
		msg:    "auth: cannot switch to personal mode while organization has more than one active member",
		status: http.StatusConflict,
		code:   "ORG_DOWNGRADE_REQUIRES_SINGLE_MEMBER",
	}
)

type codedStatusError struct {
	msg    string
	status int
	code   string
}

func (e *codedStatusError) Error() string     { return e.msg }
func (e *codedStatusError) HTTPStatus() int   { return e.status }
func (e *codedStatusError) ErrorCode() string { return e.code }

// RateLimitError wraps ErrRateLimited with a RetryAfter duration for HTTP 429 responses.
type RateLimitError struct {
	RetryAfter time.Duration
	Message    string
}

func (e *RateLimitError) Error() string {
	if e != nil && e.Message != "" {
		return e.Message
	}
	return ErrRateLimited.Error()
}

func (e *RateLimitError) Unwrap() error {
	return ErrRateLimited
}

// ValidRole returns true if role is one of the 4 FDBase RBAC roles.
func ValidRole(role string) bool {
	switch role {
	case RoleOwner, RoleAdmin, RoleFDE, RoleMember:
		return true
	default:
		return false
	}
}

// ValidMode returns true if mode is "opc" or "enterprise".
func ValidMode(mode string) bool {
	return mode == ModeOPC || mode == ModeEnterprise
}

// NormalizeMode returns a canonical operating mode ("opc" or "enterprise"),
// falling back to DefaultOrgMode ("opc") when empty or unrecognized.
func NormalizeMode(mode string) string {
	m := strings.ToLower(strings.TrimSpace(mode))
	if ValidMode(m) {
		return m
	}
	return DefaultOrgMode
}

// PermissionRank returns the strictly ordered numeric rank: read(1) < write(2) < admin(3).
// Unknown permissions return 0.
func PermissionRank(perm string) int {
	switch perm {
	case PermRead:
		return 1
	case PermWrite:
		return 2
	case PermAdmin:
		return 3
	default:
		return 0
	}
}

// ValidPermission returns true if perm is read, write, or admin.
func ValidPermission(perm string) bool {
	return PermissionRank(perm) > 0
}

// ValidSubjectType returns true if subjectType is org, department, or user.
func ValidSubjectType(subjectType string) bool {
	switch subjectType {
	case SubjectOrg, SubjectDepartment, SubjectUser:
		return true
	default:
		return false
	}
}

// Organization models a row in the organizations table.
type Organization struct {
	ID              string          `json:"id"`
	Slug            string          `json:"slug"`
	Name            string          `json:"name"`
	Mode            string          `json:"mode"`
	BaseCurrency    string          `json:"base_currency"`
	DefaultLocale   string          `json:"default_locale"`
	DefaultTimezone string          `json:"default_timezone"`
	Settings        json.RawMessage `json:"settings"`
	CreatedAt       time.Time       `json:"created_at"`
	UpdatedAt       time.Time       `json:"updated_at"`
}

// UpdateOrganizationInput holds mutable organization preference fields.
type UpdateOrganizationInput struct {
	OrgID           string  `json:"-"`
	Name            *string `json:"name,omitempty"`
	Mode            *string `json:"mode,omitempty"`
	BaseCurrency    *string `json:"base_currency,omitempty"`
	DefaultLocale   *string `json:"default_locale,omitempty"`
	DefaultTimezone *string `json:"default_timezone,omitempty"`
}

// UpdateProfileInput holds mutable current-user profile and roaming preference fields.
type UpdateProfileInput struct {
	DisplayName *string `json:"display_name,omitempty"`
	Locale      *string `json:"locale,omitempty"`
	Timezone    *string `json:"timezone,omitempty"`
}

// SessionInfo models an active interactive auth_sessions row for session management UI.
type SessionInfo struct {
	ID          string    `json:"id"`
	IPAddr      string    `json:"ip_addr"`
	UserAgent   string    `json:"user_agent"`
	CreatedAt   time.Time `json:"created_at"`
	LastSeenAt  time.Time `json:"last_seen_at"`
	ExpiresAt   time.Time `json:"expires_at"`
	Current     bool      `json:"current"`
	ClientKind  string    `json:"client_kind,omitempty"`
	ClientLabel string    `json:"client_label,omitempty"`
}

// OrgSessionInfo models an active interactive session across an organization for admin security governance.
type OrgSessionInfo struct {
	ID          string    `json:"id"`
	UserID      string    `json:"user_id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	Email       string    `json:"email,omitempty"`
	Role        string    `json:"role"`
	IPAddr      string    `json:"ip_addr"`
	UserAgent   string    `json:"user_agent"`
	CreatedAt   time.Time `json:"created_at"`
	LastSeenAt  time.Time `json:"last_seen_at"`
	ExpiresAt   time.Time `json:"expires_at"`
	Current     bool      `json:"current"`
	ClientKind  string    `json:"client_kind,omitempty"`
	ClientLabel string    `json:"client_label,omitempty"`
}

// APITokenScopeInfo describes a supported scope for Personal Access Tokens.
type APITokenScopeInfo struct {
	Scope       string `json:"scope"`
	Label       string `json:"label"`
	LabelZh     string `json:"label_zh"`
	Description string `json:"description"`
	DescZh      string `json:"description_zh"`
}

// DefaultAPITokenScopes returns the catalog of supported PAT scopes.
func DefaultAPITokenScopes() []APITokenScopeInfo {
	return []APITokenScopeInfo{
		{
			Scope:       "desktop",
			Label:       "Desktop Sidecar",
			LabelZh:     "桌面端后台服务",
			Description: "Scoped desktop bearer token for background sync, compute node, and WebView ticket minting.",
			DescZh:      "桌面端受限 Bearer Token，用于后台同步、算力节点接入与一次性 WebView 会话票据换取。",
		},
		{
			Scope:       "read",
			Label:       "Read Only",
			LabelZh:     "只读访问",
			Description: "Read spaces, files, tables, knowledge base, and query endpoints.",
			DescZh:      "读取空间、文档、业务表、知识库及查询接口。",
		},
		{
			Scope:       "cli",
			Label:       "CLI & Automation",
			LabelZh:     "CLI 与自动化",
			Description: "Use the fdbase CLI, sync spaces, and trigger workspace automation.",
			DescZh:      "用于 fdbase CLI 命令行同步、空间读写与自动化脚本。",
		},
		{
			Scope:       "mcp",
			Label:       "MCP Tools",
			LabelZh:     "MCP 工具接入",
			Description: "Connect external AI assistants and IDEs via Model Context Protocol.",
			DescZh:      "允许外部 AI 助手或 IDE 通过 MCP 协议调用工具与资源。",
		},
		{
			Scope:       "write",
			Label:       "Workspace Write",
			LabelZh:     "空间写入",
			Description: "Create and update workspace files, tables, projects, and meetings.",
			DescZh:      "创建或更新工作空间文件、业务表、项目与会议记录。",
		},
		{
			Scope:       "*",
			Label:       "Full Access",
			LabelZh:     "完全访问",
			Description: "Full API access within your account permissions (excluding cookie-only admin mutations).",
			DescZh:      "拥有当前账号权限范围内的全部 API 访问权（不含仅限 Cookie 的高危管理操作）。",
		},
	}
}

// OIDCDiscoveryTestResult reports live OIDC discovery and JWKS reachability diagnostics.
type OIDCDiscoveryTestResult struct {
	OK                    bool   `json:"ok"`
	LatencyMS             int64  `json:"latency_ms"`
	Issuer                string `json:"issuer,omitempty"`
	AuthorizationEndpoint string `json:"authorization_endpoint,omitempty"`
	TokenEndpoint         string `json:"token_endpoint,omitempty"`
	JWKSURI               string `json:"jwks_uri,omitempty"`
	UserInfoEndpoint      string `json:"userinfo_endpoint,omitempty"`
	JWKSKeyCount          int    `json:"jwks_key_count"`
	PKCES256Supported     bool   `json:"pkce_s256_supported"`
	Error                 string `json:"error,omitempty"`
}

// ChangePasswordInput holds parameters for self-service password change.
type ChangePasswordInput struct {
	CurrentPassword      string `json:"current_password"`
	NewPassword          string `json:"new_password"`
	RevokeOtherSessions  *bool  `json:"revoke_other_sessions,omitempty"`
	RevokeTokensAndNodes *bool  `json:"revoke_tokens_and_nodes,omitempty"`
}

// ChangePasswordResult returns rotated session material and revocation count.
type ChangePasswordResult struct {
	SessionID         string    `json:"-"`
	SessionToken      string    `json:"-"`
	SessionExpiresAt  time.Time `json:"-"`
	RevokedSessions   int       `json:"revoked_sessions"`
	RevokedTokens     int       `json:"revoked_tokens"`
	AuthVersion       int       `json:"auth_version"`
	RevokeNodesNeeded bool      `json:"-"`
}

// AdminResetPasswordInput holds parameters for owner/admin password reset of a member.
type AdminResetPasswordInput struct {
	NewPassword   string `json:"new_password,omitempty"`
	RequireChange *bool  `json:"require_change,omitempty"`
}

// AdminResetPasswordResult returns the updated user and any generated temporary password.
type AdminResetPasswordResult struct {
	User               User   `json:"user"`
	TemporaryPassword  string `json:"temporary_password,omitempty"`
	MustChangePassword bool   `json:"must_change_password"`
	RevokedSessions    int    `json:"revoked_sessions"`
	RevokedTokens      int    `json:"revoked_tokens"`
}

// PairCodePreview contains non-consuming preview metadata for fdb://pair human confirmation.
type PairCodePreview struct {
	OrgName     string    `json:"org_name"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	Origin      string    `json:"origin"`
	ExpiresAt   time.Time `json:"expires_at"`
}

// User models a row in the users table (never exposing password_hash).
type User struct {
	ID                 string         `json:"id"`
	OrgID              string         `json:"org_id"`
	DepartmentID       *string        `json:"department_id,omitempty"`
	Username           string         `json:"username"`
	Email              string         `json:"email"`
	DisplayName        string         `json:"display_name"`
	Role               string         `json:"role"`
	Locale             string         `json:"locale"`
	Timezone           string         `json:"timezone"`
	Status             string         `json:"status"`
	AuthVersion        int            `json:"auth_version"`
	MustChangePassword bool           `json:"must_change_password"`
	HasPassword        bool           `json:"has_password"`
	Preferences        string         `json:"preferences"`
	ABACAttrs          map[string]any `json:"abac_attrs,omitempty"`
	BusinessRoles      []string       `json:"business_roles,omitempty"`
	MonthlyBudgetCents *int64         `json:"monthly_budget_cents,omitempty"`
	CreatedAt          time.Time      `json:"created_at"`
	UpdatedAt          time.Time      `json:"updated_at"`
}

// DefaultDesktopTokenScopes returns the canonical scope set granted to Desktop Bearer Tokens.
func DefaultDesktopTokenScopes() []string {
	return []string{"desktop", "read", "write", "compute_node"}
}

// WebSessionTicketResult returns a single-use short-lived ticket redeemable by an embedded WebView
// to obtain a standard HttpOnly fdbase_session cookie without exposing the Desktop Bearer Token.
type WebSessionTicketResult struct {
	Ticket    string    `json:"ticket"`
	ExpiresAt time.Time `json:"expires_at"`
}

// Principal represents the authenticated actor attached to a request context.
type Principal struct {
	User        User           `json:"user"`
	Org         Organization   `json:"org"`
	AuthMethod  string         `json:"auth_method"`
	SessionID   string         `json:"session_id,omitempty"`
	TokenID     string         `json:"token_id,omitempty"`
	TokenPrefix string         `json:"token_prefix,omitempty"`
	Scopes      []string       `json:"scopes,omitempty"`
	Attrs       map[string]any `json:"attrs,omitempty"`
}

// Attr returns the named ABAC attribute from the principal's attribute envelope.
func (p Principal) Attr(key string) (any, bool) {
	if len(p.Attrs) == 0 {
		return nil, false
	}
	v, ok := p.Attrs[key]
	return v, ok
}

// CloneAttrs returns a deep-copied map of the principal's ABAC attributes so downstream
// policy evaluators cannot mutate the authenticated Principal in place.
func (p Principal) CloneAttrs() map[string]any {
	if len(p.Attrs) == 0 {
		return nil
	}
	return cloneAttrMap(p.Attrs, 0)
}

func cloneAttrMap(src map[string]any, depth int) map[string]any {
	if src == nil || depth > 8 {
		return nil
	}
	out := make(map[string]any, len(src))
	for k, v := range src {
		out[k] = cloneAttrValue(v, depth+1)
	}
	return out
}

func cloneAttrValue(v any, depth int) any {
	switch x := v.(type) {
	case map[string]any:
		if depth > 8 {
			return nil
		}
		return cloneAttrMap(x, depth)
	case []string:
		if x == nil || depth > 8 {
			return nil
		}
		cp := make([]string, len(x))
		copy(cp, x)
		return cp
	case []any:
		if x == nil || depth > 8 {
			return nil
		}
		cp := make([]any, len(x))
		for i, item := range x {
			cp[i] = cloneAttrValue(item, depth+1)
		}
		return cp
	default:
		return v
	}
}

// IsPublicChannelVisibility reports whether visibility denotes a space-wide public #channel
// ("space") subject to DECISIONS #20 minimal public visibility downgrade.
func IsPublicChannelVisibility(visibility string) bool {
	return strings.EqualFold(strings.TrimSpace(visibility), "space")
}

// IsPublicChannelPrincipal reports whether this principal has been downgraded to the
// synthetic channel_public least-privilege execution identity.
func (p Principal) IsPublicChannelPrincipal() bool {
	return strings.EqualFold(strings.TrimSpace(p.User.Role), RoleChannelPublic)
}

// DerivePublicChannelPrincipal derives a least-privilege auth.Principal for tool and
// ontology executions triggered inside a space-wide public #channel (visibility="space",
// DECISIONS #20 / L2-06). It never mutates base or publicScopeAttrs.
func DerivePublicChannelPrincipal(base Principal, spaceID string, publicScopeAttrs map[string]any) Principal {
	sid := strings.TrimSpace(spaceID)
	orgID := strings.TrimSpace(base.Org.ID)
	if orgID == "" {
		orgID = strings.TrimSpace(base.User.OrgID)
	}

	var attrs map[string]any
	if len(publicScopeAttrs) > 0 {
		attrs = cloneAttrMap(publicScopeAttrs, 0)
	}
	if attrs == nil {
		attrs = make(map[string]any, 3)
	}
	attrs["visibility"] = "space"

	var userID string
	if sid != "" {
		userID = "space:" + sid
		attrs["public_space_id"] = sid
		attrs["caller_principals"] = []string{userID}
	} else {
		delete(attrs, "public_space_id")
		delete(attrs, "caller_principals")
	}

	return Principal{
		User: User{
			ID:     userID,
			OrgID:  orgID,
			Role:   RoleChannelPublic,
			Status: StatusActive,
		},
		Org: Organization{
			ID:   orgID,
			Slug: strings.TrimSpace(base.Org.Slug),
			Name: strings.TrimSpace(base.Org.Name),
			Mode: strings.TrimSpace(base.Org.Mode),
		},
		AuthMethod: AuthMethodDerived,
		Scopes:     []string{PermRead},
		Attrs:      attrs,
	}
}

// IsDesktopToken reports whether this principal authenticated using a scoped fdb_dt_ Desktop Bearer Token.
func (p Principal) IsDesktopToken() bool {
	return p.AuthMethod == AuthMethodBearer && strings.HasPrefix(p.TokenPrefix, DesktopTokenPrefix)
}

// HasScope reports whether this principal's token grants scope (or wildcard "*").
func (p Principal) HasScope(scope string) bool {
	if p.AuthMethod == AuthMethodCookie && !p.IsPublicChannelPrincipal() {
		return true
	}
	want := strings.TrimSpace(scope)
	for _, s := range p.Scopes {
		if s == "*" || s == want {
			return true
		}
	}
	return false
}

// SetupStatus describes whether the instance has completed initial /setup bootstrap.
type SetupStatus struct {
	Initialized     bool   `json:"initialized"`
	OrgID           string `json:"org_id,omitempty"`
	OrgName         string `json:"org_name,omitempty"`
	Mode            string `json:"mode"`
	BaseCurrency    string `json:"base_currency"`
	DefaultLocale   string `json:"default_locale"`
	DefaultTimezone string `json:"default_timezone"`
}

// BootstrapInput holds parameters for first-run cold-start initialization.
type BootstrapInput struct {
	OrgName         string `json:"org_name"`
	Mode            string `json:"mode"`
	BaseCurrency    string `json:"base_currency"`
	DefaultLocale   string `json:"default_locale"`
	DefaultTimezone string `json:"default_timezone"`
	Username        string `json:"username"`
	Email           string `json:"email,omitempty"`
	DisplayName     string `json:"display_name,omitempty"`
	Password        string `json:"password"`
	IP              string `json:"-"`
	UserAgent       string `json:"-"`
}

// BootstrapResult returns the created/updated org, owner user, personal space, and initial session token.
type BootstrapResult struct {
	Org               Organization `json:"org"`
	User              User         `json:"user"`
	PersonalSpaceID   string       `json:"personal_space_id"`
	PersonalSpaceSlug string       `json:"personal_space_slug"`
	SessionID         string       `json:"session_id"`
	SessionToken      string       `json:"-"`
	SessionExpiresAt  time.Time    `json:"session_expires_at"`
}

// LoginResult returns the issued raw session token along with user and organization metadata.
type LoginResult struct {
	SessionID    string       `json:"session_id"`
	SessionToken string       `json:"-"`
	ExpiresAt    time.Time    `json:"expires_at"`
	User         User         `json:"user"`
	Org          Organization `json:"org"`
}

// APIToken models a row in the api_tokens table (never exposing token_hash or raw secret).
type APIToken struct {
	ID          string     `json:"id"`
	OrgID       string     `json:"org_id"`
	UserID      string     `json:"user_id"`
	Name        string     `json:"name"`
	TokenPrefix string     `json:"token_prefix"`
	Scopes      []string   `json:"scopes"`
	LastUsedAt  *time.Time `json:"last_used_at,omitempty"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	RevokedAt   *time.Time `json:"revoked_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
}

// CreatedAPIToken pairs the persisted token metadata with the one-time plaintext fdb_... token.
type CreatedAPIToken struct {
	Token    APIToken `json:"token"`
	RawToken string   `json:"raw_token"`
}

// CreateUserInput holds fields for creating a new organization user.
type CreateUserInput struct {
	OrgID              string  `json:"org_id,omitempty"`
	DepartmentID       *string `json:"department_id,omitempty"`
	Username           string  `json:"username"`
	Email              string  `json:"email,omitempty"`
	DisplayName        string  `json:"display_name,omitempty"`
	Role               string  `json:"role"`
	Locale             string  `json:"locale,omitempty"`
	Timezone           string  `json:"timezone,omitempty"`
	Password           string  `json:"password"`
	MonthlyBudgetCents *int64  `json:"monthly_budget_cents,omitempty"`
}

// SpaceGrant models a row in the space_grants table.
type SpaceGrant struct {
	ID          string    `json:"id"`
	SpaceID     string    `json:"space_id"`
	SubjectType string    `json:"subject_type"`
	SubjectID   string    `json:"subject_id"`
	Permission  string    `json:"permission"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// UpsertSpaceGrantInput holds parameters for granting or updating access on a space.
type UpsertSpaceGrantInput struct {
	SpaceID     string `json:"space_id"`
	SubjectType string `json:"subject_type"`
	SubjectID   string `json:"subject_id"`
	Permission  string `json:"permission"`
}

// AuthRevokedPayload is the CloudEvents Data payload emitted on auth.revoked.
type AuthRevokedPayload struct {
	UserID      string `json:"user_id"`
	OrgID       string `json:"org_id"`
	AuthVersion int    `json:"auth_version"`
	RevokedBy   string `json:"revoked_by"`
	Reason      string `json:"reason"`
}

// SpaceGrantsChangedPayload is the CloudEvents Data payload emitted on space_grants.changed.
type SpaceGrantsChangedPayload struct {
	SpaceID     string `json:"space_id"`
	SubjectType string `json:"subject_type,omitempty"`
	SubjectID   string `json:"subject_id,omitempty"`
	Permission  string `json:"permission,omitempty"`
	Action      string `json:"action"` // upsert | delete
}
