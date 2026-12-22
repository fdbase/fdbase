package gateway

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

const (
	runTokenPrefix     = "fdrt_v1"
	DefaultRunTokenTTL = 15 * time.Minute
	MaxRunTokenTTL     = 24 * time.Hour
)

var (
	ErrRunTokenInvalid = errors.New("gateway: invalid run token")
	ErrRunTokenExpired = errors.New("gateway: run token expired")
	ErrRunTokenRevoked = errors.New("gateway: run token revoked")
)

// RunTokenClaims describes the signed short-lived identity & policy carried by an agent RunToken.
type RunTokenClaims struct {
	RunID          string   `json:"run_id"`
	OrgID          string   `json:"org_id"`
	UserID         string   `json:"user_id,omitempty"`
	SpaceID        string   `json:"space_id,omitempty"`
	ConversationID string   `json:"conversation_id,omitempty"`
	ModelPolicy    string   `json:"model_policy"`
	Scopes         []string `json:"scopes,omitempty"`
	IssuedAt       int64    `json:"iat"`
	IssuedAtNano   int64    `json:"iat_ns,omitempty"`
	ExpiresAt      int64    `json:"exp"`
}

// RunTokenManager issues, verifies, and immediately revokes short-lived HMAC-SHA256
// RunTokens backed by Vault's "run-token:v1" HKDF domain key.
type RunTokenManager struct {
	vault      *platformcrypto.Vault
	defaultTTL time.Duration
	now        func() time.Time

	mu           sync.RWMutex
	lastNano     int64
	revokedRuns  map[string]time.Time // run_id -> revocation expiry watermark
	revokedUsers map[string]int64     // user_id -> monotonic nano cutoff (iat_ns <= cutoff is revoked)
}

// NewRunTokenManager initializes a RunTokenManager using the given Vault.
func NewRunTokenManager(vault *platformcrypto.Vault, defaultTTL time.Duration) (*RunTokenManager, error) {
	if vault == nil {
		return nil, errors.New("gateway: vault is required for RunTokenManager")
	}
	if defaultTTL <= 0 {
		defaultTTL = DefaultRunTokenTTL
	}
	return &RunTokenManager{
		vault:        vault,
		defaultTTL:   defaultTTL,
		now:          time.Now,
		revokedRuns:  make(map[string]time.Time),
		revokedUsers: make(map[string]int64),
	}, nil
}

// SetClock overrides the internal clock (intended for deterministic tests).
func (m *RunTokenManager) SetClock(fn func() time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if fn == nil {
		m.now = time.Now
		return
	}
	m.now = fn
}

// Issue signs and returns a compact RunToken string: fdrt_v1.<payload_b64url>.<sig_b64url>.
func (m *RunTokenManager) Issue(claims RunTokenClaims, ttl time.Duration) (string, error) {
	if strings.TrimSpace(claims.RunID) == "" {
		return "", fmt.Errorf("%w: run_id is required", ErrRunTokenInvalid)
	}
	if strings.TrimSpace(claims.OrgID) == "" {
		return "", fmt.Errorf("%w: org_id is required", ErrRunTokenInvalid)
	}
	if claims.ModelPolicy == "" {
		claims.ModelPolicy = ModelPolicyAny
	}
	if claims.ModelPolicy != ModelPolicyAny && claims.ModelPolicy != ModelPolicyLocalOnly {
		return "", fmt.Errorf("%w: unsupported model_policy %q", ErrRunTokenInvalid, claims.ModelPolicy)
	}
	if ttl <= 0 {
		ttl = m.defaultTTL
	}
	if ttl > MaxRunTokenTTL {
		ttl = MaxRunTokenTTL
	}

	m.mu.Lock()
	now := m.now().UTC()
	ns := now.UnixNano()
	if ns <= m.lastNano {
		ns = m.lastNano + 1
	}
	m.lastNano = ns
	m.mu.Unlock()

	claims.IssuedAt = now.Unix()
	claims.IssuedAtNano = ns
	if claims.ExpiresAt == 0 {
		claims.ExpiresAt = now.Add(ttl).Unix()
	}

	rawJSON, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("gateway: marshal run token claims: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(rawJSON)
	signingInput := runTokenPrefix + "." + payloadB64

	sig, err := m.vault.HMACSign(platformcrypto.DomainRunToken, []byte(signingInput))
	if err != nil {
		return "", fmt.Errorf("gateway: sign run token: %w", err)
	}
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)
	return signingInput + "." + sigB64, nil
}

// Verify validates signature, expiration, and immediate run_id/user_id revocations.
func (m *RunTokenManager) Verify(token string) (RunTokenClaims, error) {
	token = strings.TrimSpace(token)
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != runTokenPrefix || parts[1] == "" || parts[2] == "" {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}

	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	signingInput := parts[0] + "." + parts[1]
	if !m.vault.HMACVerify(platformcrypto.DomainRunToken, []byte(signingInput), sig) {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}

	var claims RunTokenClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	if claims.RunID == "" || claims.OrgID == "" {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	if claims.ModelPolicy == "" {
		claims.ModelPolicy = ModelPolicyAny
	}

	m.mu.RLock()
	now := m.now().UTC()
	_, runRevoked := m.revokedRuns[claims.RunID]
	userCutoff, userRevoked := m.revokedUsers[claims.UserID]
	m.mu.RUnlock()

	if claims.ExpiresAt <= now.Unix() {
		return RunTokenClaims{}, ErrRunTokenExpired
	}
	if runRevoked {
		return RunTokenClaims{}, ErrRunTokenRevoked
	}
	if userRevoked && claims.UserID != "" {
		tokenNano := claims.IssuedAtNano
		if tokenNano == 0 {
			tokenNano = time.Unix(claims.IssuedAt, 0).UnixNano()
		}
		if tokenNano <= userCutoff {
			return RunTokenClaims{}, ErrRunTokenRevoked
		}
	}

	return claims, nil
}

// RevokeRun immediately revokes a run_id in memory (effective in <=1ms).
func (m *RunTokenManager) RevokeRun(runID string) {
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	m.revokedRuns[runID] = now.Add(MaxRunTokenTTL)
	m.gcLocked(now)
}

// RevokeUser immediately revokes all currently issued tokens for userID in memory (effective in <=1ms).
func (m *RunTokenManager) RevokeUser(userID string) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	ns := now.UnixNano()
	if ns < m.lastNano {
		ns = m.lastNano
	}
	m.lastNano = ns
	m.revokedUsers[userID] = ns
	m.gcLocked(now)
}

// IsRunRevoked reports whether runID is currently in the revocation table.
func (m *RunTokenManager) IsRunRevoked(runID string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.revokedRuns[strings.TrimSpace(runID)]
	return ok
}

func (m *RunTokenManager) gcLocked(now time.Time) {
	if len(m.revokedRuns) <= 1024 {
		return
	}
	for id, until := range m.revokedRuns {
		if now.After(until) {
			delete(m.revokedRuns, id)
		}
	}
}

// WriteTokenFile atomically writes token to path with strict 0600 permissions (tmp + rename),
// supporting hot rotation for pi's `"apiKey": "!cat /run/fdbase/token"` without partial reads.
func WriteTokenFile(path, token string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return errors.New("gateway: token file path is required")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("gateway: create token dir: %w", err)
	}

	tmp, err := os.CreateTemp(dir, ".fdbase-token-*")
	if err != nil {
		return fmt.Errorf("gateway: create temp token file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("gateway: chmod temp token file: %w", err)
	}
	if _, err := tmp.WriteString(token); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("gateway: write temp token file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("gateway: sync temp token file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("gateway: close temp token file: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return fmt.Errorf("gateway: enforce 0600 on temp token file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("gateway: atomic rename token file: %w", err)
	}
	cleanup = false
	return nil
}

// ClearTokenFile atomically replaces the token file with an empty 0600 file so Warm idle
// agent workers hold zero valid credentials on disk.
func ClearTokenFile(path string) error {
	return WriteTokenFile(path, "")
}
