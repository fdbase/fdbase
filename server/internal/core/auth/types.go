package auth

import (
	"encoding/json"
	"errors"
	"time"
)

const (
	// Roles (4-tier RBAC locked in ARCHITECTURE.md §3.2 & 0003_kernel_core.sql).
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleFDE    = "fde"
	RoleMember = "member"

	// Space grant permissions (strictly ordered: read < write < admin).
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

	// User lifecycle statuses.
	StatusActive   = "active"
	StatusDisabled = "disabled"

	// Auth methods attached to Principal.
	AuthMethodCookie = "cookie"
	AuthMethodBearer = "bearer"

	// SessionCookieName is the HttpOnly session cookie name.
	SessionCookieName = "fdbase_session"
	// LegacySessionCookieName is accepted during upgrade from FDBox to FDBase.
	LegacySessionCookieName = "fdbox_session"

	// APITokenPrefix prefixes all generated personal/service API tokens.
	APITokenPrefix = "fdb_"

	// EventTypeAuthRevoked is the CloudEvents v1.0 control event emitted when a user is disabled/revoked.
	EventTypeAuthRevoked = "auth.revoked"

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
	// ErrInvalidChallenge is returned when a one-time auth challenge code is missing, expired, or already consumed (HTTP 401).
	ErrInvalidChallenge = errors.New("auth: invalid or expired challenge code")
)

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
	ID                 string    `json:"id"`
	OrgID              string    `json:"org_id"`
	DepartmentID       *string   `json:"department_id,omitempty"`
	Username           string    `json:"username"`
	Email              string    `json:"email"`
	DisplayName        string    `json:"display_name"`
	Role               string    `json:"role"`
	Locale             string    `json:"locale"`
	Timezone           string    `json:"timezone"`
	Status             string    `json:"status"`
	AuthVersion        int       `json:"auth_version"`
	MustChangePassword bool      `json:"must_change_password"`
	HasPassword        bool      `json:"has_password"`
	Preferences        string    `json:"preferences"`
	MonthlyBudgetCents *int64    `json:"monthly_budget_cents,omitempty"`
	CreatedAt          time.Time `json:"created_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// Principal represents the authenticated actor attached to a request context.
type Principal struct {
	User       User         `json:"user"`
	Org        Organization `json:"org"`
	AuthMethod string       `json:"auth_method"`
	SessionID  string       `json:"session_id,omitempty"`
	TokenID    string       `json:"token_id,omitempty"`
	Scopes     []string     `json:"scopes,omitempty"`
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
