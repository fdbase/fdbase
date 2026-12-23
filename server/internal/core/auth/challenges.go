package auth

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	ChallengeKindOIDCState        = "oidc_state"
	ChallengeKindDesktopOIDCCode  = "desktop_oidc_code"
	ChallengeKindPairCode         = "pair_code"
	ChallengeKindCLIAuthCode      = "cli_auth_code"
	ChallengeKindCLIDeviceCode    = "cli_device_code"
	ChallengeKindWebSessionTicket = "web_session_ticket"

	DefaultDesktopOIDCCodeTTL  = 60 * time.Second
	DefaultPairCodeTTL         = 120 * time.Second
	DefaultCLIAuthCodeTTL      = 120 * time.Second
	DefaultCLIDeviceCodeTTL    = 10 * time.Minute
	DefaultWebSessionTicketTTL = 60 * time.Second
)

// AuthChallenge models a row in the short-lived auth_challenges table.
type AuthChallenge struct {
	Kind          string          `json:"kind"`
	OrgID         string          `json:"org_id,omitempty"`
	UserID        string          `json:"user_id,omitempty"`
	Origin        string          `json:"origin"`
	CodeChallenge string          `json:"code_challenge,omitempty"`
	UserCode      string          `json:"user_code,omitempty"`
	Payload       json.RawMessage `json:"payload"`
	ExpiresAt     time.Time       `json:"expires_at"`
	ConsumedAt    *time.Time      `json:"consumed_at,omitempty"`
	CreatedAt     time.Time       `json:"created_at"`
}

// CreateChallengeInput defines parameters for storing a hashed single-use challenge.
type CreateChallengeInput struct {
	Kind          string
	RawCode       string
	OrgID         string
	UserID        string
	Origin        string
	CodeChallenge string
	UserCode      string
	Payload       any
	TTL           time.Duration
}

// EnsureAuthChallengesSchema idempotently ensures auth_challenges and users.must_change_password exist.
func EnsureAuthChallengesSchema(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS auth_challenges (
			code_hash      BYTEA PRIMARY KEY,
			kind           TEXT NOT NULL CHECK (kind IN (
			                   'oidc_state',
			                   'desktop_oidc_code',
			                   'pair_code',
			                   'cli_auth_code',
			                   'cli_device_code',
			                   'web_session_ticket'
			               )),
			org_id         UUID REFERENCES organizations(id) ON DELETE CASCADE,
			user_id        UUID REFERENCES users(id) ON DELETE CASCADE,
			origin         TEXT NOT NULL DEFAULT '',
			code_challenge TEXT NOT NULL DEFAULT '',
			user_code      TEXT,
			payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
			expires_at     TIMESTAMPTZ NOT NULL,
			consumed_at    TIMESTAMPTZ,
			created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
		);
		CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON auth_challenges (expires_at);
		CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_challenges_user_code
			ON auth_challenges (user_code)
			WHERE user_code IS NOT NULL AND consumed_at IS NULL;
		ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
	`)
	if err != nil {
		return fmt.Errorf("auth: ensure auth_challenges schema: %w", err)
	}
	return nil
}

// CreateChallenge hashes RawCode (generating a 128-bit/256-bit CSPRNG code if empty) and inserts
// a short-lived single-use challenge row into PostgreSQL auth_challenges.
func (s *Service) CreateChallenge(ctx context.Context, in CreateChallengeInput) (rawCode string, expiresAt time.Time, err error) {
	rawCode = strings.TrimSpace(in.RawCode)
	if rawCode == "" {
		rawCode, err = randomURLToken(24) // 192-bit CSPRNG (>= 128-bit)
		if err != nil {
			return "", time.Time{}, fmt.Errorf("auth: generate challenge code: %w", err)
		}
	}
	ttl := in.TTL
	if ttl <= 0 {
		ttl = DefaultPairCodeTTL
	}
	now := s.now()
	expiresAt = now.Add(ttl)

	payloadBytes := []byte(`{}`)
	if in.Payload != nil {
		if raw, ok := in.Payload.(json.RawMessage); ok && len(raw) > 0 {
			payloadBytes = raw
		} else if b, mErr := json.Marshal(in.Payload); mErr == nil && len(b) > 0 {
			payloadBytes = b
		}
	}

	var orgArg, userArg, userCodeArg any
	if v := strings.TrimSpace(in.OrgID); v != "" {
		orgArg = v
	}
	if v := strings.TrimSpace(in.UserID); v != "" {
		userArg = v
	}
	if v := strings.TrimSpace(in.UserCode); v != "" {
		userCodeArg = v
	}

	codeHash := sha256Bytes(rawCode)
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO auth_challenges (
			code_hash, kind, org_id, user_id, origin, code_challenge, user_code, payload, expires_at, created_at
		) VALUES ($1, $2, $3::uuid, $4::uuid, $5, $6, $7, $8::jsonb, $9, $10)
	`, codeHash, in.Kind, orgArg, userArg, strings.TrimSpace(in.Origin), strings.TrimSpace(in.CodeChallenge), userCodeArg, string(payloadBytes), expiresAt, now); err != nil {
		return "", time.Time{}, mapPGError("create auth challenge", err)
	}
	return rawCode, expiresAt, nil
}

// PeekChallenge fetches an unconsumed, non-expired challenge without consuming it.
func (s *Service) PeekChallenge(ctx context.Context, kind, rawCode string) (AuthChallenge, error) {
	rawCode = strings.TrimSpace(rawCode)
	if rawCode == "" {
		return AuthChallenge{}, ErrInvalidChallenge
	}
	codeHash := sha256Bytes(rawCode)
	now := s.now()

	var ch AuthChallenge
	var orgID, userID, userCode *string
	err := s.pool.QueryRow(ctx, `
		SELECT kind, org_id::text, user_id::text, origin, code_challenge, user_code, payload, expires_at, consumed_at, created_at
		FROM auth_challenges
		WHERE code_hash = $1
		  AND kind = $2
		  AND consumed_at IS NULL
		  AND expires_at > $3
	`, codeHash, kind, now).Scan(
		&ch.Kind, &orgID, &userID, &ch.Origin, &ch.CodeChallenge, &userCode, &ch.Payload,
		&ch.ExpiresAt, &ch.ConsumedAt, &ch.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AuthChallenge{}, ErrInvalidChallenge
		}
		return AuthChallenge{}, fmt.Errorf("auth: peek challenge: %w", err)
	}
	if orgID != nil {
		ch.OrgID = *orgID
	}
	if userID != nil {
		ch.UserID = *userID
	}
	if userCode != nil {
		ch.UserCode = *userCode
	}
	return ch, nil
}

// ConsumeChallenge atomically marks a challenge as consumed in PostgreSQL (safe across HA replicas)
// and returns the challenge record. If expectedOrigin is non-empty, origin must match.
func (s *Service) ConsumeChallenge(ctx context.Context, kind, rawCode, expectedOrigin string) (AuthChallenge, error) {
	rawCode = strings.TrimSpace(rawCode)
	if rawCode == "" {
		return AuthChallenge{}, ErrInvalidChallenge
	}
	codeHash := sha256Bytes(rawCode)
	now := s.now()

	var ch AuthChallenge
	var orgID, userID, userCode *string
	err := s.pool.QueryRow(ctx, `
		UPDATE auth_challenges
		SET consumed_at = $3
		WHERE code_hash = $1
		  AND kind = $2
		  AND ($4 = '' OR origin = $4)
		  AND consumed_at IS NULL
		  AND expires_at > $3
		RETURNING kind, org_id::text, user_id::text, origin, code_challenge, user_code, payload, expires_at, consumed_at, created_at
	`, codeHash, kind, now, strings.TrimSpace(expectedOrigin)).Scan(
		&ch.Kind, &orgID, &userID, &ch.Origin, &ch.CodeChallenge, &userCode, &ch.Payload,
		&ch.ExpiresAt, &ch.ConsumedAt, &ch.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AuthChallenge{}, ErrInvalidChallenge
		}
		return AuthChallenge{}, fmt.Errorf("auth: consume challenge: %w", err)
	}
	if orgID != nil {
		ch.OrgID = *orgID
	}
	if userID != nil {
		ch.UserID = *userID
	}
	if userCode != nil {
		ch.UserCode = *userCode
	}
	return ch, nil
}

// PruneExpiredChallenges removes expired rows from auth_challenges.
func (s *Service) PruneExpiredChallenges(ctx context.Context) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM auth_challenges WHERE expires_at < $1`, s.now())
	if err != nil {
		return 0, fmt.Errorf("auth: prune expired challenges: %w", err)
	}
	return tag.RowsAffected(), nil
}

// CreateWebSessionTicket mints a single-use short-lived (60s) ticket that a Desktop WebView
// can exchange via POST /api/v1/auth/web-ticket/exchange for a standard HttpOnly session cookie.
func (s *Service) CreateWebSessionTicket(ctx context.Context, user User, origin string) (WebSessionTicketResult, error) {
	if strings.TrimSpace(user.ID) == "" || strings.TrimSpace(user.OrgID) == "" {
		return WebSessionTicketResult{}, fmt.Errorf("%w: user id and org id are required", ErrInvalidInput)
	}
	if user.Status != "" && user.Status != StatusActive {
		return WebSessionTicketResult{}, ErrUserDisabled
	}
	rawTicket, expiresAt, err := s.CreateChallenge(ctx, CreateChallengeInput{
		Kind:   ChallengeKindWebSessionTicket,
		OrgID:  user.OrgID,
		UserID: user.ID,
		Origin: strings.TrimSpace(origin),
		TTL:    DefaultWebSessionTicketTTL,
	})
	if err != nil {
		return WebSessionTicketResult{}, err
	}
	return WebSessionTicketResult{
		Ticket:    rawTicket,
		ExpiresAt: expiresAt,
	}, nil
}

// ExchangeWebSessionTicket atomically consumes a single-use web_session_ticket and issues a
// fresh interactive HttpOnly session for the owning active user.
func (s *Service) ExchangeWebSessionTicket(ctx context.Context, rawTicket, ip, userAgent string) (LoginResult, error) {
	ch, err := s.ConsumeChallenge(ctx, ChallengeKindWebSessionTicket, rawTicket, "")
	if err != nil {
		return LoginResult{}, err
	}
	if ch.UserID == "" {
		return LoginResult{}, ErrInvalidChallenge
	}
	return s.CreateSessionForUser(ctx, ch.UserID, ip, userAgent)
}

// isValidPKCEVerifier checks RFC 7636 §4.1: length [43..128] and unreserved charset [A-Za-z0-9\-._~].
func isValidPKCEVerifier(v string) bool {
	if len(v) < 43 || len(v) > 128 {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '.' || c == '_' || c == '~' {
			continue
		}
		return false
	}
	return true
}

// isValidPKCES256Challenge checks RFC 7636 §4.2: exact 43-char unpadded base64url SHA-256 digest.
func isValidPKCES256Challenge(c string) bool {
	if len(c) != 43 {
		return false
	}
	for i := 0; i < len(c); i++ {
		b := c[i]
		if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '-' || b == '_' {
			continue
		}
		return false
	}
	return true
}

// VerifyPKCES256 validates a raw PKCE code_verifier against an S256 code_challenge per RFC 7636 §4.1-4.6.
func VerifyPKCES256(codeVerifier, expectedChallenge string) bool {
	if !isValidPKCEVerifier(codeVerifier) || !isValidPKCES256Challenge(expectedChallenge) {
		return false
	}
	computed := pkceChallengeS256(codeVerifier)
	return subtle.ConstantTimeCompare([]byte(computed), []byte(expectedChallenge)) == 1
}
