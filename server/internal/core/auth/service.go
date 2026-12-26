package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	// Advisory lock key ("fdb-boot") used inside Bootstrap transactions to serialize concurrent setups.
	bootstrapAdvisoryLockKey int64 = 0x6664625f626f6f74

	// Throttle last_seen_at / last_used_at updates to avoid write amplification on read-heavy traffic.
	activityTouchInterval = time.Minute

	// Valid dummy Argon2id PHC string matching locked parameters (m=32MiB, t=3, p=2) used to
	// equalize response timing when a user does not exist or has no local password.
	dummyArgon2PHC = "$argon2id$v=19$m=32768,t=3,p=2$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

	userSelectCols = `id::text, org_id::text, department_id::text, username, COALESCE(email, ''), display_name,
		role, locale, timezone, status, auth_version, must_change_password, (password_hash IS NOT NULL AND password_hash <> ''),
		preferences, COALESCE(abac_attrs, '{}'::jsonb), monthly_budget_cents, created_at, updated_at`

	userSelectColsAliased = `u.id::text, u.org_id::text, u.department_id::text, u.username, COALESCE(u.email, ''), u.display_name,
		u.role, u.locale, u.timezone, u.status, u.auth_version, u.must_change_password, (u.password_hash IS NOT NULL AND u.password_hash <> ''),
		u.preferences, COALESCE(u.abac_attrs, '{}'::jsonb), u.monthly_budget_cents, u.created_at, u.updated_at`
)

var (
	usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,31}$`)
	currencyRe = regexp.MustCompile(`^[A-Z]{3}$`)
)

// Option configures optional dependencies or behavior of Service.
type Option func(*Service)

// WithHasher injects a custom Argon2id PasswordHasher.
func WithHasher(h *crypto.PasswordHasher) Option {
	return func(s *Service) {
		if h != nil {
			s.hasher = h
		}
	}
}

// WithSessionTTL overrides the default session lifetime (7 days).
func WithSessionTTL(ttl time.Duration) Option {
	return func(s *Service) {
		if ttl > 0 {
			s.sessionTTL = ttl
		}
	}
}

// WithClock overrides time.Now for deterministic tests.
func WithClock(nowFn func() time.Time) Option {
	return func(s *Service) {
		if nowFn != nil {
			s.now = nowFn
		}
	}
}

// WithLoginRateLimiter injects a custom LoginRateLimiter.
func WithLoginRateLimiter(limiter *LoginRateLimiter) Option {
	return func(s *Service) {
		if limiter != nil {
			s.rateLimiter = limiter
		}
	}
}

// WithRateLimitDisabled disables login/password throttling (intended for isolated unit tests).
func WithRateLimitDisabled() Option {
	return func(s *Service) {
		s.rateLimiter = NewLoginRateLimiter(RateLimitConfig{Disabled: true})
	}
}

// WithAuthCacheTTL configures the in-process L1 LRU cache TTL for AuthenticateSession,
// AuthenticateAPIToken, CanAccessSpace, and EffectiveSpacePerm (defaults to 30s).
// Pass <= 0 to disable L1 caching.
func WithAuthCacheTTL(ttl time.Duration) Option {
	return func(s *Service) {
		s.cacheTTL = ttl
		s.cacheTTLSet = true
	}
}

// WithAuthCacheCapacity overrides the maximum entry capacity per auth L1 LRU cache.
func WithAuthCacheCapacity(capacity int) Option {
	return func(s *Service) {
		if capacity > 0 {
			s.cacheCapacity = capacity
		}
	}
}

// WithActivityFlushInterval configures how often buffered last_seen_at / last_used_at
// updates are batch-flushed to PostgreSQL.
func WithActivityFlushInterval(interval time.Duration) Option {
	return func(s *Service) {
		if interval > 0 {
			s.activityFlushInterval = interval
		}
	}
}

// Service implements FDBase microkernel authentication, cold-start bootstrap,
// API tokens, user lifecycle, and 4-role / space_grants RBAC against PostgreSQL 17.
type Service struct {
	pool                  *pgxpool.Pool
	bus                   drivers.EventBus
	hasher                *crypto.PasswordHasher
	rateLimiter           *LoginRateLimiter
	sessionTTL            time.Duration
	cacheTTL              time.Duration
	cacheTTLSet           bool
	cacheCapacity         int
	activityFlushInterval time.Duration
	cache                 *authCache
	activity              *activityBatcher
	busSubs               []drivers.Subscription
	haMu                  sync.RWMutex
	haBus                 AuthInvalidationBus
	haUnsub               func()
	now                   func() time.Time
}

// NewService constructs a core auth Service backed by pool and an optional CloudEvents EventBus.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus, opts ...Option) *Service {
	svc := &Service{
		pool:                  pool,
		bus:                   bus,
		rateLimiter:           NewLoginRateLimiter(RateLimitConfig{}),
		sessionTTL:            DefaultSessionTTL,
		cacheTTL:              DefaultAuthCacheTTL,
		cacheCapacity:         DefaultAuthCacheCapacity,
		activityFlushInterval: DefaultActivityFlushInterval,
		now:                   func() time.Time { return time.Now().UTC() },
	}
	for _, opt := range opts {
		if opt != nil {
			opt(svc)
		}
	}
	if !svc.cacheTTLSet {
		svc.cacheTTL = DefaultAuthCacheTTL
	}
	svc.cache = newAuthCache(svc.cacheTTL, svc.cacheCapacity)
	svc.activity = newActivityBatcher(pool, svc.activityFlushInterval)

	// Automatically subscribe to auth.revoked and space_grants.changed for instant L1 invalidation.
	if bus != nil {
		if sub, err := bus.Subscribe(EventTypeAuthRevoked, func(_ context.Context, evt drivers.Event) {
			var payload AuthRevokedPayload
			if json.Unmarshal(evt.Data, &payload) == nil && strings.TrimSpace(payload.UserID) != "" {
				svc.InvalidateUser(payload.UserID)
			} else {
				svc.InvalidateAllCaches()
			}
		}); err == nil && sub != nil {
			svc.busSubs = append(svc.busSubs, sub)
		}
		if sub, err := bus.Subscribe(EventTypeSpaceGrantsChanged, func(_ context.Context, evt drivers.Event) {
			var payload SpaceGrantsChangedPayload
			if json.Unmarshal(evt.Data, &payload) == nil && strings.TrimSpace(payload.SpaceID) != "" {
				svc.InvalidateSpace(payload.SpaceID)
			} else if strings.TrimSpace(evt.SpaceID) != "" {
				svc.InvalidateSpace(evt.SpaceID)
			} else {
				svc.InvalidateAllCaches()
			}
		}); err == nil && sub != nil {
			svc.busSubs = append(svc.busSubs, sub)
		}
	}
	return svc
}

// InvalidateUser immediately evicts all cached sessions, API tokens, and space permissions for userID.
func (s *Service) InvalidateUser(userID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.InvalidateUser(userID)
}

// InvalidateSpace immediately evicts all cached space permission entries for spaceID.
func (s *Service) InvalidateSpace(spaceID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.InvalidateSpace(spaceID)
}

// InvalidateAllCaches clears all in-process auth L1 LRU caches.
func (s *Service) InvalidateAllCaches() {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.InvalidateAll()
}

// FlushActivity synchronously flushes any buffered last_seen_at / last_used_at updates to PG17.
func (s *Service) FlushActivity(ctx context.Context) error {
	if s == nil || s.activity == nil {
		return nil
	}
	return s.activity.Flush(ctx)
}

// Close unsubscribes cache-invalidation listeners and flushes buffered session/token activity updates.
func (s *Service) Close(ctx context.Context) error {
	if s == nil {
		return nil
	}
	for _, sub := range s.busSubs {
		if sub != nil {
			sub.Unsubscribe()
		}
	}
	s.busSubs = nil
	s.SetControlBus(nil)
	if s.activity != nil {
		return s.activity.Close(ctx)
	}
	return nil
}

// RateLimiter returns the service's LoginRateLimiter instance.
func (s *Service) RateLimiter() *LoginRateLimiter {
	if s == nil {
		return nil
	}
	return s.rateLimiter
}

func (s *Service) hashPassword(ctx context.Context, password string) (string, error) {
	if s.hasher != nil {
		return s.hasher.Hash(ctx, password)
	}
	return crypto.HashPassword(ctx, password)
}

func (s *Service) verifyPassword(ctx context.Context, password, encodedHash string) (bool, error) {
	if s.hasher != nil {
		return s.hasher.Verify(ctx, password, encodedHash)
	}
	return crypto.VerifyPassword(ctx, password, encodedHash)
}

// SetupStatus reports whether an owner account has configured a non-empty password_hash
// and returns the default organization's locale, currency, and mode metadata.
func (s *Service) SetupStatus(ctx context.Context) (SetupStatus, error) {
	status := SetupStatus{
		Mode:            DefaultOrgMode,
		BaseCurrency:    "USD",
		DefaultLocale:   "en",
		DefaultTimezone: "UTC",
	}

	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM users
			WHERE role = 'owner'
			  AND password_hash IS NOT NULL
			  AND password_hash <> ''
		)
	`).Scan(&status.Initialized); err != nil {
		return SetupStatus{}, fmt.Errorf("auth: check setup status: %w", err)
	}

	var org Organization
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, name, mode, base_currency, default_locale, default_timezone, settings, created_at, updated_at
		FROM organizations
		ORDER BY (slug = 'default') DESC, created_at ASC
		LIMIT 1
	`).Scan(
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency,
		&org.DefaultLocale, &org.DefaultTimezone, &org.Settings, &org.CreatedAt, &org.UpdatedAt,
	)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return SetupStatus{}, fmt.Errorf("auth: load default organization: %w", err)
	}
	if err == nil {
		status.OrgID = org.ID
		status.OrgName = org.Name
		status.Mode = NormalizeMode(org.Mode)
		status.BaseCurrency = org.BaseCurrency
		status.DefaultLocale = org.DefaultLocale
		status.DefaultTimezone = org.DefaultTimezone
	}
	return status, nil
}

// Bootstrap initializes the default organization, creates or updates the owner account with an
// Argon2id password hash, provisions the owner's personal-<username> space with admin space_grant,
// and issues the first auth_sessions token. Returns ErrAlreadyInitialized if an owner already has a password.
func (s *Service) Bootstrap(ctx context.Context, in BootstrapInput) (BootstrapResult, error) {
	username, err := normalizeUsername(in.Username)
	if err != nil {
		return BootstrapResult{}, err
	}
	if len(in.Password) < MinPasswordLength {
		return BootstrapResult{}, fmt.Errorf("%w: password must be at least %d characters", ErrInvalidInput, MinPasswordLength)
	}

	mode := strings.TrimSpace(strings.ToLower(in.Mode))
	if mode == "" {
		mode = DefaultOrgMode
	}
	if !ValidMode(mode) {
		return BootstrapResult{}, fmt.Errorf("%w: mode must be opc or enterprise", ErrInvalidInput)
	}

	orgName := strings.TrimSpace(in.OrgName)
	if orgName == "" {
		orgName = "FDBase Workspace"
	}
	baseCurrency := strings.TrimSpace(strings.ToUpper(in.BaseCurrency))
	if baseCurrency == "" {
		baseCurrency = "USD"
	}
	defaultLocale := strings.TrimSpace(in.DefaultLocale)
	if defaultLocale == "" {
		defaultLocale = "en"
	}
	defaultTimezone := strings.TrimSpace(in.DefaultTimezone)
	if defaultTimezone == "" {
		defaultTimezone = "UTC"
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = username
	}
	email := nullableEmail(in.Email)

	// Fast pre-check before spending Argon2id CPU/memory if already initialized.
	var alreadyInit bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM users
			WHERE role = 'owner'
			  AND password_hash IS NOT NULL
			  AND password_hash <> ''
		)
	`).Scan(&alreadyInit); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: pre-check setup status: %w", err)
	}
	if alreadyInit {
		return BootstrapResult{}, ErrAlreadyInitialized
	}

	passwordHash, err := s.hashPassword(ctx, in.Password)
	if err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: hash owner password: %w", err)
	}

	rawToken, tokenHash, err := generateOpaqueToken("")
	if err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: generate session token: %w", err)
	}
	now := s.now()
	expiresAt := now.Add(s.sessionTTL)
	ipVal := parseNullableIP(in.IP)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: begin bootstrap tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, bootstrapAdvisoryLockKey); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: acquire bootstrap lock: %w", err)
	}

	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM users
			WHERE role = 'owner'
			  AND password_hash IS NOT NULL
			  AND password_hash <> ''
		)
	`).Scan(&alreadyInit); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: check bootstrap status: %w", err)
	}
	if alreadyInit {
		return BootstrapResult{}, ErrAlreadyInitialized
	}

	// Upsert default organization.
	var org Organization
	if err := tx.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone, updated_at)
		VALUES ('default', $1, $2, $3, $4, $5, $6)
		ON CONFLICT (slug) DO UPDATE SET
			name = EXCLUDED.name,
			mode = EXCLUDED.mode,
			base_currency = EXCLUDED.base_currency,
			default_locale = EXCLUDED.default_locale,
			default_timezone = EXCLUDED.default_timezone,
			updated_at = EXCLUDED.updated_at
		RETURNING id::text, slug, name, mode, base_currency, default_locale, default_timezone, settings, created_at, updated_at
	`, orgName, mode, baseCurrency, defaultLocale, defaultTimezone, now).Scan(
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency,
		&org.DefaultLocale, &org.DefaultTimezone, &org.Settings, &org.CreatedAt, &org.UpdatedAt,
	); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: upsert default organization: %w", err)
	}

	// Update existing seeded uninitialized owner if present; otherwise insert a fresh owner.
	var seededOwnerID string
	seedErr := tx.QueryRow(ctx, `
		SELECT id::text
		FROM users
		WHERE org_id = $1
		  AND role = 'owner'
		  AND (password_hash IS NULL OR password_hash = '')
		ORDER BY created_at ASC
		LIMIT 1
	`, org.ID).Scan(&seededOwnerID)

	var user User
	switch {
	case seedErr == nil:
		err = scanUser(tx.QueryRow(ctx, `
			UPDATE users
			SET username = $2,
				email = $3,
				display_name = $4,
				role = 'owner',
				locale = $5,
				timezone = $6,
				password_hash = $7,
				status = 'active',
				must_change_password = false,
				updated_at = $8
			WHERE id = $1
			RETURNING `+userSelectCols+`
		`, seededOwnerID, username, email, displayName, defaultLocale, defaultTimezone, passwordHash, now), &user)
	case errors.Is(seedErr, pgx.ErrNoRows):
		err = scanUser(tx.QueryRow(ctx, `
			INSERT INTO users (org_id, username, email, display_name, role, locale, timezone, password_hash, status, must_change_password, updated_at)
			VALUES ($1, $2, $3, $4, 'owner', $5, $6, $7, 'active', false, $8)
			RETURNING `+userSelectCols+`
		`, org.ID, username, email, displayName, defaultLocale, defaultTimezone, passwordHash, now), &user)
	default:
		return BootstrapResult{}, fmt.Errorf("auth: lookup seeded owner: %w", seedErr)
	}
	if err != nil {
		return BootstrapResult{}, mapPGError("upsert owner user", err)
	}

	// Localize default seeded space names to match the workspace org.Mode and default_locale.
	if err := localizeDefaultSpacesTx(ctx, tx, org.ID, org.Mode, defaultLocale, now); err != nil {
		return BootstrapResult{}, err
	}

	// Provision personal-<username> space and admin space_grant.
	personalSpaceID, personalSpaceSlug, err := provisionPersonalSpaceTx(ctx, tx, org.ID, user, now)
	if err != nil {
		return BootstrapResult{}, err
	}

	// Issue initial auth_sessions token.
	var sessionID string
	if err := tx.QueryRow(ctx, `
		INSERT INTO auth_sessions (user_id, token_hash, ip_addr, user_agent, expires_at, last_seen_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $6)
		RETURNING id::text
	`, user.ID, tokenHash, ipVal, strings.TrimSpace(in.UserAgent), expiresAt, now).Scan(&sessionID); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: create bootstrap session: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return BootstrapResult{}, fmt.Errorf("auth: commit bootstrap tx: %w", err)
	}

	return BootstrapResult{
		Org:               org,
		User:              user,
		PersonalSpaceID:   personalSpaceID,
		PersonalSpaceSlug: personalSpaceSlug,
		SessionID:         sessionID,
		SessionToken:      rawToken,
		SessionExpiresAt:  expiresAt,
	}, nil
}

// UpdateOrganization updates mutable organization preferences (name, mode, base_currency, default_locale, default_timezone).
func (s *Service) UpdateOrganization(ctx context.Context, in UpdateOrganizationInput) (Organization, error) {
	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		return Organization{}, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}

	var (
		namePtr     *string
		modePtr     *string
		currencyPtr *string
		localePtr   *string
		timezonePtr *string
	)

	if in.Name != nil {
		v := strings.TrimSpace(*in.Name)
		if v == "" {
			return Organization{}, fmt.Errorf("%w: organization name cannot be empty", ErrInvalidInput)
		}
		namePtr = &v
	}
	if in.Mode != nil {
		v := strings.ToLower(strings.TrimSpace(*in.Mode))
		if !ValidMode(v) {
			return Organization{}, fmt.Errorf("%w: mode must be opc or enterprise", ErrInvalidInput)
		}
		modePtr = &v
	}
	if in.BaseCurrency != nil {
		v := strings.ToUpper(strings.TrimSpace(*in.BaseCurrency))
		if !currencyRe.MatchString(v) {
			return Organization{}, fmt.Errorf("%w: base_currency must be a 3-letter ISO currency code", ErrInvalidInput)
		}
		currencyPtr = &v
	}
	if in.DefaultLocale != nil {
		v := strings.TrimSpace(*in.DefaultLocale)
		if v == "" {
			return Organization{}, fmt.Errorf("%w: default_locale cannot be empty", ErrInvalidInput)
		}
		localePtr = &v
	}
	if in.DefaultTimezone != nil {
		v := strings.TrimSpace(*in.DefaultTimezone)
		if v == "" {
			return Organization{}, fmt.Errorf("%w: default_timezone cannot be empty", ErrInvalidInput)
		}
		if _, err := time.LoadLocation(v); err != nil {
			return Organization{}, fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, v)
		}
		timezonePtr = &v
	}

	if modePtr != nil && *modePtr == ModeOPC {
		var activeUsers int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM users
			WHERE org_id = $1::uuid AND status = 'active'
		`, orgID).Scan(&activeUsers); err != nil {
			return Organization{}, mapPGError("count active organization members", err)
		}
		if activeUsers > 1 {
			return Organization{}, ErrOrgDowngradeRequiresSingleMember
		}
	}

	var org Organization
	err := s.pool.QueryRow(ctx, `
		UPDATE organizations
		SET
			name             = COALESCE($2, name),
			mode             = COALESCE($3, mode),
			base_currency    = COALESCE($4, base_currency),
			default_locale   = COALESCE($5, default_locale),
			default_timezone = COALESCE($6, default_timezone),
			updated_at       = $7
		WHERE id = $1::uuid
		RETURNING id::text, slug, name, mode, base_currency, default_locale, default_timezone, settings, created_at, updated_at
	`, orgID, namePtr, modePtr, currencyPtr, localePtr, timezonePtr, s.now()).Scan(
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency,
		&org.DefaultLocale, &org.DefaultTimezone, &org.Settings, &org.CreatedAt, &org.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Organization{}, ErrNotFound
		}
		return Organization{}, mapPGError("update organization", err)
	}
	if localePtr != nil || modePtr != nil {
		_ = localizeDefaultSpaces(ctx, s.pool, org.ID, org.Mode, org.DefaultLocale, s.now())
	}
	s.InvalidateAllCaches()
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{Kind: "all", OrgID: org.ID})
	return org, nil
}

// Login verifies username + Argon2id password, enforces status='active', persists a SHA-256
// auth_sessions record, and returns the raw 32-byte base64url session token with User and Org.
func (s *Service) Login(ctx context.Context, username, password, ip string) (LoginResult, error) {
	return s.LoginWithUserAgent(ctx, username, password, ip, "")
}

// LoginWithUserAgent behaves like Login while also recording the HTTP User-Agent on auth_sessions.
// It enforces IP + account rate limiting before Argon2id, supports username or email login, and
// runs a constant-parameter dummy Argon2id check on unknown/SSO-only accounts to prevent timing oracles.
func (s *Service) LoginWithUserAgent(ctx context.Context, username, password, ip, userAgent string) (LoginResult, error) {
	uname := strings.ToLower(strings.TrimSpace(username))
	if uname == "" || password == "" {
		return LoginResult{}, ErrInvalidCredentials
	}

	if s.rateLimiter != nil {
		if allowed, retryAfter := s.rateLimiter.Allow(ip, uname); !allowed {
			return LoginResult{}, &RateLimitError{
				RetryAfter: retryAfter,
				Message:    "too many login attempts, please retry later",
			}
		}
	}

	var (
		user         User
		org          Organization
		rawABAC      []byte
		passwordHash *string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT
			`+userSelectColsAliased+`, u.password_hash,
			o.id::text, o.slug, o.name, o.mode, o.base_currency, o.default_locale, o.default_timezone,
			o.settings, o.created_at, o.updated_at
		FROM users u
		JOIN organizations o ON o.id = u.org_id
		WHERE lower(u.username) = $1 OR lower(u.email) = $1
		ORDER BY (lower(u.username) = $1) DESC
		LIMIT 1
	`, uname).Scan(
		&user.ID, &user.OrgID, &user.DepartmentID, &user.Username, &user.Email, &user.DisplayName,
		&user.Role, &user.Locale, &user.Timezone, &user.Status, &user.AuthVersion,
		&user.MustChangePassword, &user.HasPassword, &user.Preferences, &rawABAC,
		&user.MonthlyBudgetCents, &user.CreatedAt, &user.UpdatedAt, &passwordHash,
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency, &org.DefaultLocale, &org.DefaultTimezone,
		&org.Settings, &org.CreatedAt, &org.UpdatedAt,
	)
	if err == nil {
		applyUserABACBytes(&user, rawABAC)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = s.verifyPassword(ctx, password, dummyArgon2PHC)
			if s.rateLimiter != nil {
				s.rateLimiter.RecordFailure(uname)
			}
			return LoginResult{}, ErrInvalidCredentials
		}
		return LoginResult{}, fmt.Errorf("auth: lookup user for login: %w", err)
	}

	if !orgAllowsPasswordLogin(org) {
		_, _ = s.verifyPassword(ctx, password, dummyArgon2PHC)
		return LoginResult{}, ErrPasswordLoginDisabled
	}

	if passwordHash == nil || *passwordHash == "" {
		_, _ = s.verifyPassword(ctx, password, dummyArgon2PHC)
		if s.rateLimiter != nil {
			s.rateLimiter.RecordFailure(uname)
		}
		return LoginResult{}, ErrInvalidCredentials
	}

	ok, err := s.verifyPassword(ctx, password, *passwordHash)
	if err != nil {
		if errors.Is(err, crypto.ErrInvalidPasswordPHC) || errors.Is(err, crypto.ErrEmptyPassword) {
			if s.rateLimiter != nil {
				s.rateLimiter.RecordFailure(uname)
			}
			return LoginResult{}, ErrInvalidCredentials
		}
		return LoginResult{}, fmt.Errorf("auth: verify password: %w", err)
	}
	if !ok {
		if s.rateLimiter != nil {
			s.rateLimiter.RecordFailure(uname)
		}
		return LoginResult{}, ErrInvalidCredentials
	}
	if user.Status != StatusActive {
		if s.rateLimiter != nil {
			s.rateLimiter.RecordFailure(uname)
		}
		return LoginResult{}, ErrUserDisabled
	}

	if s.rateLimiter != nil {
		s.rateLimiter.RecordSuccess(uname)
		if user.Username != "" && !strings.EqualFold(user.Username, uname) {
			s.rateLimiter.RecordSuccess(user.Username)
		}
	}

	rawToken, tokenHash, err := generateOpaqueToken("")
	if err != nil {
		return LoginResult{}, fmt.Errorf("auth: generate session token: %w", err)
	}
	now := s.now()
	expiresAt := now.Add(s.sessionTTL)
	ipVal := parseNullableIP(ip)

	var sessionID string
	if err := s.pool.QueryRow(ctx, `
		INSERT INTO auth_sessions (user_id, token_hash, ip_addr, user_agent, expires_at, last_seen_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $6)
		RETURNING id::text
	`, user.ID, tokenHash, ipVal, strings.TrimSpace(userAgent), expiresAt, now).Scan(&sessionID); err != nil {
		return LoginResult{}, fmt.Errorf("auth: insert session: %w", err)
	}

	return LoginResult{
		SessionID:    sessionID,
		SessionToken: rawToken,
		ExpiresAt:    expiresAt,
		User:         user,
		Org:          org,
	}, nil
}

// Logout revokes the session matching rawToken (idempotent).
func (s *Service) Logout(ctx context.Context, rawToken string) error {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return nil
	}
	tokenHash := sha256Bytes(rawToken)
	var sessionID string
	_ = s.pool.QueryRow(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE token_hash = $1 AND revoked_at IS NULL
		RETURNING id::text
	`, tokenHash, s.now()).Scan(&sessionID)
	if key, ok := toTokenHashKey(tokenHash); ok && s.cache != nil {
		s.cache.InvalidateSessionHash(key)
	}
	if sessionID != "" {
		s.broadcastCacheInvalidation(authCacheInvalidationPayload{
			Kind:      "session",
			SessionID: sessionID,
		})
	}
	return nil
}

// AuthenticateSession validates a raw session token against auth_sessions, enforcing
// non-revoked, non-expired, and active user status. Hot hits are served from the L1 LRU
// cache in 0 DB RTT and last_seen_at touches are coalesced asynchronously.
func (s *Service) AuthenticateSession(ctx context.Context, rawToken string) (Principal, error) {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return Principal{}, ErrUnauthorized
	}
	hashKey := sha256HashKey(rawToken)
	now := s.now()

	if s.cache != nil {
		if cached, sessionID, shouldTouch, ok := s.cache.GetSession(hashKey, now); ok {
			if shouldTouch && s.activity != nil {
				s.activity.TouchSession(sessionID, now)
			}
			return cached, nil
		}
	}
	if s.pool == nil {
		return Principal{}, ErrUnauthorized
	}
	missHash := hashKey
	tokenHash := missHash[:]

	var (
		sessionID      string
		expiresAt      time.Time
		revokedAt      *time.Time
		lastSeenAt     time.Time
		user           User
		org            Organization
		rawABAC        []byte
		deptName       string
		externalDeptID string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT
			s.id::text, s.expires_at, s.revoked_at, s.last_seen_at,
			`+userSelectColsAliased+`,
			o.id::text, o.slug, o.name, o.mode, o.base_currency, o.default_locale, o.default_timezone,
			o.settings, o.created_at, o.updated_at,
			COALESCE(d.name, ''), COALESCE(d.external_dept_id, '')
		FROM auth_sessions s
		JOIN users u ON u.id = s.user_id
		JOIN organizations o ON o.id = u.org_id
		LEFT JOIN departments d ON d.id = u.department_id
		WHERE s.token_hash = $1
		LIMIT 1
	`, tokenHash).Scan(
		&sessionID, &expiresAt, &revokedAt, &lastSeenAt,
		&user.ID, &user.OrgID, &user.DepartmentID, &user.Username, &user.Email, &user.DisplayName,
		&user.Role, &user.Locale, &user.Timezone, &user.Status, &user.AuthVersion,
		&user.MustChangePassword, &user.HasPassword, &user.Preferences, &rawABAC,
		&user.MonthlyBudgetCents, &user.CreatedAt, &user.UpdatedAt,
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency, &org.DefaultLocale, &org.DefaultTimezone,
		&org.Settings, &org.CreatedAt, &org.UpdatedAt,
		&deptName, &externalDeptID,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Principal{}, ErrUnauthorized
		}
		return Principal{}, fmt.Errorf("auth: authenticate session: %w", err)
	}
	applyUserABACBytes(&user, rawABAC)

	if revokedAt != nil || !expiresAt.After(now) {
		return Principal{}, ErrUnauthorized
	}
	if user.Status != StatusActive {
		return Principal{}, fmt.Errorf("%w: %w", ErrUnauthorized, ErrUserDisabled)
	}

	effectiveLastSeen := lastSeenAt
	if now.Sub(lastSeenAt) >= activityTouchInterval {
		effectiveLastSeen = now
		if s.activity != nil {
			s.activity.TouchSession(sessionID, now)
		}
	}

	principal := Principal{
		User:       user,
		Org:        org,
		AuthMethod: AuthMethodCookie,
		SessionID:  sessionID,
		Attrs:      buildPrincipalAttrs(user, org, deptName, externalDeptID),
	}
	if s.cache != nil {
		s.cache.PutSession(hashKey, principal, expiresAt, effectiveLastSeen, now)
	}
	return principal, nil
}

// CreateAPIToken issues a new fdb_-prefixed API token whose SHA-256 hash is stored in api_tokens.
// Empty scopes are rejected (Fail-Closed) and every scope is checked against user.Role's allowlist.
func (s *Service) CreateAPIToken(ctx context.Context, user User, name string, scopes []string, expiresAt *time.Time) (CreatedAPIToken, error) {
	validatedScopes, err := ValidateAPITokenScopes(user.Role, scopes)
	if err != nil {
		return CreatedAPIToken{}, err
	}
	return s.createOpaqueAPIToken(ctx, user, name, APITokenPrefix, validatedScopes, expiresAt)
}

// CreateDesktopToken issues a scoped fdb_dt_-prefixed Desktop Bearer Token backed by api_tokens.
// It decouples native desktop background services (sync, compute node, sidecar) from WebView cookies.
func (s *Service) CreateDesktopToken(ctx context.Context, user User, deviceName string, scopes []string, expiresAt *time.Time) (CreatedAPIToken, error) {
	name := strings.TrimSpace(deviceName)
	if name == "" {
		name = "FDBase Desktop"
	} else if !strings.HasPrefix(strings.ToLower(name), "desktop:") {
		name = "Desktop: " + name
	}
	if len(scopes) == 0 {
		scopes = DefaultDesktopTokenScopes()
	}
	validatedScopes, err := ValidateAPITokenScopes(user.Role, scopes)
	if err != nil {
		return CreatedAPIToken{}, err
	}
	if expiresAt == nil {
		exp := s.now().Add(DefaultDesktopTokenTTL)
		expiresAt = &exp
	}
	return s.createOpaqueAPIToken(ctx, user, name, DesktopTokenPrefix, validatedScopes, expiresAt)
}

func (s *Service) createOpaqueAPIToken(ctx context.Context, user User, name, tokenPrefix string, scopes []string, expiresAt *time.Time) (CreatedAPIToken, error) {
	if strings.TrimSpace(user.ID) == "" || strings.TrimSpace(user.OrgID) == "" {
		return CreatedAPIToken{}, fmt.Errorf("%w: user id and org id are required", ErrInvalidInput)
	}
	if user.Status != "" && user.Status != StatusActive {
		return CreatedAPIToken{}, ErrUserDisabled
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return CreatedAPIToken{}, fmt.Errorf("%w: token name is required", ErrInvalidInput)
	}
	if scopes == nil {
		scopes = []string{}
	}

	rawToken, tokenHash, err := generateOpaqueToken(tokenPrefix)
	if err != nil {
		return CreatedAPIToken{}, fmt.Errorf("auth: generate api token: %w", err)
	}
	prefix := rawToken
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}

	var tok APIToken
	if err := s.pool.QueryRow(ctx, `
		INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		RETURNING id::text, org_id::text, user_id::text, name, token_prefix, scopes, last_used_at, expires_at, revoked_at, created_at
	`, user.OrgID, user.ID, name, prefix, tokenHash, scopes, expiresAt, s.now()).Scan(
		&tok.ID, &tok.OrgID, &tok.UserID, &tok.Name, &tok.TokenPrefix,
		&tok.Scopes, &tok.LastUsedAt, &tok.ExpiresAt, &tok.RevokedAt, &tok.CreatedAt,
	); err != nil {
		return CreatedAPIToken{}, mapPGError("create api token", err)
	}
	if tok.Scopes == nil {
		tok.Scopes = []string{}
	}

	return CreatedAPIToken{
		Token:    tok,
		RawToken: rawToken,
	}, nil
}

// AuthenticateAPIToken validates an fdb_-prefixed (including scoped fdb_dt_ desktop) bearer token
// against api_tokens, enforcing non-revoked, non-expired, and active user status.
func (s *Service) AuthenticateAPIToken(ctx context.Context, rawToken string) (Principal, error) {
	rawToken = strings.TrimSpace(rawToken)
	if !strings.HasPrefix(rawToken, APITokenPrefix) || len(rawToken) <= len(APITokenPrefix) {
		return Principal{}, ErrUnauthorized
	}

	hashKey := sha256HashKey(rawToken)
	now := s.now()

	if s.cache != nil {
		if cached, tokenID, shouldTouch, ok := s.cache.GetAPIToken(hashKey, now); ok {
			if shouldTouch && s.activity != nil {
				s.activity.TouchAPIToken(tokenID, now)
			}
			return cached, nil
		}
	}
	if s.pool == nil {
		return Principal{}, ErrUnauthorized
	}
	missHash := hashKey
	tokenHash := missHash[:]

	var (
		tokenID        string
		tokenPrefix    string
		scopes         []string
		lastUsedAt     *time.Time
		expiresAt      *time.Time
		revokedAt      *time.Time
		user           User
		org            Organization
		rawABAC        []byte
		deptName       string
		externalDeptID string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT
			t.id::text, t.token_prefix, t.scopes, t.last_used_at, t.expires_at, t.revoked_at,
			`+userSelectColsAliased+`,
			o.id::text, o.slug, o.name, o.mode, o.base_currency, o.default_locale, o.default_timezone,
			o.settings, o.created_at, o.updated_at,
			COALESCE(d.name, ''), COALESCE(d.external_dept_id, '')
		FROM api_tokens t
		JOIN users u ON u.id = t.user_id
		JOIN organizations o ON o.id = u.org_id
		LEFT JOIN departments d ON d.id = u.department_id
		WHERE t.token_hash = $1
		LIMIT 1
	`, tokenHash).Scan(
		&tokenID, &tokenPrefix, &scopes, &lastUsedAt, &expiresAt, &revokedAt,
		&user.ID, &user.OrgID, &user.DepartmentID, &user.Username, &user.Email, &user.DisplayName,
		&user.Role, &user.Locale, &user.Timezone, &user.Status, &user.AuthVersion,
		&user.MustChangePassword, &user.HasPassword, &user.Preferences, &rawABAC,
		&user.MonthlyBudgetCents, &user.CreatedAt, &user.UpdatedAt,
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency, &org.DefaultLocale, &org.DefaultTimezone,
		&org.Settings, &org.CreatedAt, &org.UpdatedAt,
		&deptName, &externalDeptID,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Principal{}, ErrUnauthorized
		}
		return Principal{}, fmt.Errorf("auth: authenticate api token: %w", err)
	}
	applyUserABACBytes(&user, rawABAC)

	if revokedAt != nil || (expiresAt != nil && !expiresAt.After(now)) {
		return Principal{}, ErrUnauthorized
	}
	if user.Status != StatusActive {
		return Principal{}, fmt.Errorf("%w: %w", ErrUnauthorized, ErrUserDisabled)
	}
	if scopes == nil {
		scopes = []string{}
	}

	effectiveLastUsed := lastUsedAt
	if lastUsedAt == nil || now.Sub(*lastUsedAt) >= activityTouchInterval {
		t := now
		effectiveLastUsed = &t
		if s.activity != nil {
			s.activity.TouchAPIToken(tokenID, now)
		}
	}

	principal := Principal{
		User:        user,
		Org:         org,
		AuthMethod:  AuthMethodBearer,
		TokenID:     tokenID,
		TokenPrefix: tokenPrefix,
		Scopes:      scopes,
		Attrs:       buildPrincipalAttrs(user, org, deptName, externalDeptID),
	}
	if s.cache != nil {
		s.cache.PutAPIToken(hashKey, principal, expiresAt, effectiveLastUsed, now)
	}
	return principal, nil
}

// buildPrincipalAttrs constructs the immutable ABAC attribute envelope consumed by
// downstream Ontology Security Policies (OSP), Property Security Policies (PSP), and HITL approvals.
// Precedence (lowest -> highest):
//  1. User-editable users.preferences.attrs (with security/identity/role/department keys stripped)
//  2. Admin-controlled users.abac_attrs (with Fit-Out business roles & department/dept compatibility)
//  3. Authoritative kernel identity claims (org_id, user_id, role, department table)
func buildPrincipalAttrs(user User, org Organization, deptName, externalDeptID string) map[string]any {
	attrs := make(map[string]any, 10)
	if trimmedPrefs := strings.TrimSpace(user.Preferences); trimmedPrefs != "" {
		var prefs map[string]any
		if err := json.Unmarshal([]byte(trimmedPrefs), &prefs); err == nil {
			if custom, ok := prefs["attrs"].(map[string]any); ok && len(custom) > 0 {
				for k, v := range cloneAttrMap(custom, 0) {
					lk := strings.ToLower(strings.TrimSpace(k))
					if _, reserved := reservedIdentityABACKeys[lk]; reserved {
						continue
					}
					if lk == "roles" || lk == "department" || lk == "dept" {
						continue
					}
					attrs[k] = v
				}
			}
		}
	}

	var abacDept string
	if len(user.ABACAttrs) > 0 {
		for k, v := range cloneAttrMap(user.ABACAttrs, 0) {
			lk := strings.ToLower(strings.TrimSpace(k))
			if _, reserved := reservedIdentityABACKeys[lk]; reserved {
				continue
			}
			attrs[k] = v
		}
		abacDept = firstNonEmptyAttrString(user.ABACAttrs, "department", "dept")
	}

	// Build canonical roles array combining L1 role and bound Fit-Out business roles.
	roleSet := make(map[string]struct{}, 1+len(user.BusinessRoles))
	rolesList := make([]string, 0, 1+len(user.BusinessRoles))
	if r := strings.ToLower(strings.TrimSpace(user.Role)); r != "" {
		roleSet[r] = struct{}{}
		rolesList = append(rolesList, r)
	}
	for _, br := range user.BusinessRoles {
		if norm := strings.ToLower(strings.TrimSpace(br)); norm != "" {
			if _, dup := roleSet[norm]; !dup {
				roleSet[norm] = struct{}{}
				rolesList = append(rolesList, norm)
			}
		}
	}
	for _, br := range extractStringSliceAttr(user.ABACAttrs["roles"]) {
		if _, dup := roleSet[br]; !dup {
			roleSet[br] = struct{}{}
			rolesList = append(rolesList, br)
		}
	}
	if len(rolesList) > 0 {
		attrs["roles"] = rolesList
	}

	if id := strings.TrimSpace(org.ID); id != "" {
		attrs["org_id"] = id
	}
	if slug := strings.TrimSpace(org.Slug); slug != "" {
		attrs["org_slug"] = slug
	}
	if id := strings.TrimSpace(user.ID); id != "" {
		attrs["user_id"] = id
	}
	if uname := strings.TrimSpace(user.Username); uname != "" {
		attrs["username"] = uname
	}
	if role := strings.TrimSpace(user.Role); role != "" {
		attrs["role"] = role
	}
	if email := strings.TrimSpace(user.Email); email != "" {
		attrs["email"] = email
	}
	if user.DepartmentID != nil {
		if did := strings.TrimSpace(*user.DepartmentID); did != "" {
			attrs["department_id"] = did
		}
	} else {
		delete(attrs, "department_id")
	}
	if dn := strings.TrimSpace(deptName); dn != "" {
		attrs["department"] = dn
		attrs["dept"] = dn
		attrs["department_name"] = dn
	} else if abacDept != "" {
		attrs["department"] = abacDept
		attrs["dept"] = abacDept
		delete(attrs, "department_name")
	} else {
		delete(attrs, "department")
		delete(attrs, "dept")
		delete(attrs, "department_name")
	}
	if extDept := strings.TrimSpace(externalDeptID); extDept != "" {
		attrs["external_dept_id"] = extDept
	} else {
		delete(attrs, "external_dept_id")
	}
	return attrs
}

// ListAPITokens returns all API tokens belonging to userID (most recent first).
func (s *Service) ListAPITokens(ctx context.Context, userID string) ([]APIToken, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return nil, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, user_id::text, name, token_prefix, scopes, last_used_at, expires_at, revoked_at, created_at
		FROM api_tokens
		WHERE user_id = $1
		ORDER BY created_at DESC
	`, userID)
	if err != nil {
		return nil, fmt.Errorf("auth: list api tokens: %w", err)
	}
	defer rows.Close()

	out := make([]APIToken, 0)
	for rows.Next() {
		var tok APIToken
		if err := rows.Scan(
			&tok.ID, &tok.OrgID, &tok.UserID, &tok.Name, &tok.TokenPrefix,
			&tok.Scopes, &tok.LastUsedAt, &tok.ExpiresAt, &tok.RevokedAt, &tok.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("auth: scan api token: %w", err)
		}
		if tok.Scopes == nil {
			tok.Scopes = []string{}
		}
		out = append(out, tok)
	}
	return out, rows.Err()
}

// RevokeAPIToken revokes an API token by ID if owned by actor or if actor is owner/admin.
// Admin cannot revoke an owner's API token.
func (s *Service) RevokeAPIToken(ctx context.Context, actor User, tokenID string) error {
	if _, err := uuid.Parse(tokenID); err != nil {
		return fmt.Errorf("%w: invalid token_id", ErrInvalidInput)
	}
	var ownerID, orgID, ownerRole string
	err := s.pool.QueryRow(ctx, `
		SELECT t.user_id::text, t.org_id::text, u.role
		FROM api_tokens t
		JOIN users u ON u.id = t.user_id
		WHERE t.id = $1
	`, tokenID).Scan(&ownerID, &orgID, &ownerRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return fmt.Errorf("auth: lookup api token: %w", err)
	}
	if orgID != actor.OrgID {
		return ErrForbidden
	}
	if ownerID != actor.ID {
		if actor.Role != RoleOwner && actor.Role != RoleAdmin {
			return ErrForbidden
		}
		if ownerRole == RoleOwner && actor.Role != RoleOwner {
			return fmt.Errorf("%w: admin cannot revoke owner api token", ErrForbidden)
		}
	}
	if _, err := s.pool.Exec(ctx, `UPDATE api_tokens SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`, tokenID, s.now()); err != nil {
		return fmt.Errorf("auth: revoke api token: %w", err)
	}
	if s.cache != nil {
		s.cache.InvalidateAPITokenID(tokenID)
	}
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:    "token",
		OrgID:   orgID,
		UserID:  ownerID,
		TokenID: tokenID,
	})
	return nil
}

// RotateAPIToken atomically revokes an existing API token and issues a replacement token with
// identical name, scopes, and remaining expiration (or new optional expiry).
func (s *Service) RotateAPIToken(ctx context.Context, actor User, tokenID string, expiresInDays int) (CreatedAPIToken, error) {
	if actor.Status != "" && actor.Status != StatusActive {
		return CreatedAPIToken{}, ErrUserDisabled
	}
	if _, err := uuid.Parse(tokenID); err != nil {
		return CreatedAPIToken{}, fmt.Errorf("%w: invalid token_id", ErrInvalidInput)
	}

	now := s.now()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CreatedAPIToken{}, fmt.Errorf("auth: begin rotate api token tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		ownerID   string
		orgID     string
		name      string
		scopes    []string
		expiresAt *time.Time
		revokedAt *time.Time
		createdAt time.Time
	)
	err = tx.QueryRow(ctx, `
		SELECT user_id::text, org_id::text, name, scopes, expires_at, revoked_at, created_at
		FROM api_tokens
		WHERE id = $1
		FOR UPDATE
	`, tokenID).Scan(&ownerID, &orgID, &name, &scopes, &expiresAt, &revokedAt, &createdAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return CreatedAPIToken{}, ErrNotFound
		}
		return CreatedAPIToken{}, fmt.Errorf("auth: lock api token for rotate: %w", err)
	}
	if orgID != actor.OrgID {
		return CreatedAPIToken{}, ErrForbidden
	}
	if ownerID != actor.ID {
		return CreatedAPIToken{}, fmt.Errorf("%w: only the token owner may rotate an api token", ErrForbidden)
	}
	if revokedAt != nil {
		return CreatedAPIToken{}, fmt.Errorf("%w: cannot rotate a revoked token", ErrInvalidInput)
	}

	var nextExp *time.Time
	if expiresInDays > 0 {
		t := now.AddDate(0, 0, expiresInDays)
		nextExp = &t
	} else if expiresAt != nil {
		ttl := expiresAt.Sub(createdAt)
		if ttl > 0 {
			t := now.Add(ttl)
			nextExp = &t
		} else {
			t := now.AddDate(0, 0, 90)
			nextExp = &t
		}
	}

	if scopes == nil {
		scopes = []string{}
	}

	if _, err := tx.Exec(ctx, `UPDATE api_tokens SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`, tokenID, now); err != nil {
		return CreatedAPIToken{}, fmt.Errorf("auth: revoke previous api token during rotate: %w", err)
	}

	rawToken, tokenHash, err := generateOpaqueToken(APITokenPrefix)
	if err != nil {
		return CreatedAPIToken{}, fmt.Errorf("auth: generate rotated api token: %w", err)
	}
	prefix := rawToken
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}

	var tok APIToken
	if err := tx.QueryRow(ctx, `
		INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		RETURNING id::text, org_id::text, user_id::text, name, token_prefix, scopes, last_used_at, expires_at, revoked_at, created_at
	`, orgID, ownerID, name, prefix, tokenHash, scopes, nextExp, now).Scan(
		&tok.ID, &tok.OrgID, &tok.UserID, &tok.Name, &tok.TokenPrefix,
		&tok.Scopes, &tok.LastUsedAt, &tok.ExpiresAt, &tok.RevokedAt, &tok.CreatedAt,
	); err != nil {
		return CreatedAPIToken{}, mapPGError("rotate api token", err)
	}
	if tok.Scopes == nil {
		tok.Scopes = []string{}
	}

	if err := tx.Commit(ctx); err != nil {
		return CreatedAPIToken{}, fmt.Errorf("auth: commit rotate api token tx: %w", err)
	}
	if s.cache != nil {
		s.cache.InvalidateAPITokenID(tokenID)
	}
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:    "token",
		OrgID:   orgID,
		UserID:  ownerID,
		TokenID: tokenID,
	})

	return CreatedAPIToken{
		Token:    tok,
		RawToken: rawToken,
	}, nil
}

func provisionPersonalSpaceTx(ctx context.Context, tx pgx.Tx, orgID string, user User, now time.Time) (string, string, error) {
	slug := "personal-" + user.Username
	spaceName := user.DisplayName + " Personal Space"
	if strings.HasPrefix(strings.ToLower(user.Locale), "zh") {
		spaceName = user.DisplayName + " 的个人空间"
	}

	newSpaceID := uuid.NewString()
	mountPath := "spaces/" + orgID + "/" + newSpaceID
	var spaceID string
	if err := tx.QueryRow(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, description, mount_path, updated_at)
		VALUES ($1::uuid, $2, $3, 'personal', $4, $5, 'Personal isolated workspace', $6, $7)
		ON CONFLICT (org_id, slug) DO UPDATE SET
			owner_id = EXCLUDED.owner_id,
			name = EXCLUDED.name,
			updated_at = EXCLUDED.updated_at
		RETURNING id::text
	`, newSpaceID, orgID, user.ID, slug, spaceName, mountPath, now).Scan(&spaceID); err != nil {
		return "", "", fmt.Errorf("auth: provision personal space: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission, updated_at)
		VALUES ($1, 'user', $2, 'admin', $3)
		ON CONFLICT (space_id, subject_type, subject_id) DO UPDATE SET
			permission = 'admin',
			updated_at = EXCLUDED.updated_at
	`, spaceID, user.ID, now); err != nil {
		return "", "", fmt.Errorf("auth: grant personal space admin: %w", err)
	}

	return spaceID, slug, nil
}

func generateOpaqueToken(prefix string) (raw string, hash []byte, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", nil, err
	}
	raw = prefix + base64.RawURLEncoding.EncodeToString(buf)
	return raw, sha256Bytes(raw), nil
}

func sha256HashKey(raw string) tokenHashKey {
	var buf [128]byte
	if len(raw) <= len(buf) {
		n := copy(buf[:], raw)
		return sha256.Sum256(buf[:n])
	}
	return sha256.Sum256([]byte(raw))
}

func sha256Bytes(raw string) []byte {
	sum := sha256.Sum256([]byte(raw))
	return sum[:]
}

func normalizeUsername(raw string) (string, error) {
	u := strings.ToLower(strings.TrimSpace(raw))
	if !usernameRe.MatchString(u) {
		return "", fmt.Errorf("%w: username must be 2-32 chars [a-z0-9._-] starting with alphanumeric", ErrInvalidInput)
	}
	return u, nil
}

// DefaultOrgSpaceName returns the localized default display name for the seeded `org-all` space
// according to the organization mode (`opc` -> "默认空间" / "Workspace"; `enterprise` -> "全员空间" / "Company Space").
func DefaultOrgSpaceName(mode, locale string) string {
	isZH := strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "zh")
	if NormalizeMode(mode) == ModeOPC {
		if isZH {
			return "默认空间"
		}
		return "Workspace"
	}
	if isZH {
		return "全员空间"
	}
	return "Company Space"
}

func localizeDefaultSpacesTx(ctx context.Context, tx pgx.Tx, orgID, mode, locale string, now time.Time) error {
	orgSpaceName := DefaultOrgSpaceName(mode, locale)
	personalSpaceName := "Personal Space"
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "zh") {
		personalSpaceName = "个人空间"
	}
	if _, err := tx.Exec(ctx, `
		UPDATE spaces
		SET name = $2, updated_at = $3
		WHERE org_id = $1::uuid AND slug = 'org-all'
		  AND name IN ('全员空间', 'Company Space', 'Org All', '默认空间', 'Workspace')
	`, orgID, orgSpaceName, now); err != nil {
		return fmt.Errorf("auth: localize org-all space: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		UPDATE spaces
		SET name = $2, updated_at = $3
		WHERE org_id = $1::uuid AND slug = 'personal'
		  AND name IN ('个人空间', 'Personal Space')
	`, orgID, personalSpaceName, now); err != nil {
		return fmt.Errorf("auth: localize personal space: %w", err)
	}
	return nil
}

func localizeDefaultSpaces(ctx context.Context, pool *pgxpool.Pool, orgID, mode, locale string, now time.Time) error {
	orgSpaceName := DefaultOrgSpaceName(mode, locale)
	personalSpaceName := "Personal Space"
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "zh") {
		personalSpaceName = "个人空间"
	}
	_, _ = pool.Exec(ctx, `
		UPDATE spaces
		SET name = $2, updated_at = $3
		WHERE org_id = $1::uuid AND slug = 'org-all'
		  AND name IN ('全员空间', 'Company Space', 'Org All', '默认空间', 'Workspace')
	`, orgID, orgSpaceName, now)
	_, _ = pool.Exec(ctx, `
		UPDATE spaces
		SET name = $2, updated_at = $3
		WHERE org_id = $1::uuid AND slug = 'personal'
		  AND name IN ('个人空间', 'Personal Space')
	`, orgID, personalSpaceName, now)
	return nil
}
