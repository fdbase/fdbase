package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

const (
	runTokenPrefix     = "fdrt_v1"
	DefaultRunTokenTTL = 15 * time.Minute
	MaxRunTokenTTL     = 24 * time.Hour

	revocationDBTimeout = 2 * time.Second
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

type userRevocationEntry struct {
	cutoffNano int64
	expiresAt  time.Time
}

// RunTokenManager issues, verifies, and immediately revokes short-lived HMAC-SHA256
// RunTokens backed by Vault's "run-token:v1" HKDF domain key, with optional PostgreSQL
// durability across restarts and HA ControlBus broadcast for run revocations.
type RunTokenManager struct {
	vault      *platformcrypto.Vault
	defaultTTL time.Duration
	now        func() time.Time

	mu           sync.RWMutex
	lastNano     int64
	lastGC       time.Time
	revokedRuns  map[string]time.Time           // run_id -> revocation expiry watermark
	revokedUsers map[string]userRevocationEntry // user_id -> monotonic nano cutoff + expiry watermark
	pool         *pgxpool.Pool
	haBus        *platformha.ControlBus
	unsubHA      func()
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
		revokedUsers: make(map[string]userRevocationEntry),
	}, nil
}

// AttachPool enables PostgreSQL durability for RunToken revocation watermarks and loads
// all active (unexpired) run and user revocations into memory so restarts never resurrect tokens.
func (m *RunTokenManager) AttachPool(ctx context.Context, pool *pgxpool.Pool) error {
	if m == nil || pool == nil {
		return nil
	}
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS run_token_revocations (
			kind       TEXT NOT NULL CHECK (kind IN ('run', 'user')),
			target_id  TEXT NOT NULL,
			cutoff_ns  BIGINT NOT NULL DEFAULT 0,
			expires_at TIMESTAMPTZ NOT NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (kind, target_id)
		);
		CREATE INDEX IF NOT EXISTS idx_run_token_revocations_expires_at
			ON run_token_revocations (expires_at);
	`); err != nil {
		return fmt.Errorf("gateway: ensure run_token_revocations table: %w", err)
	}

	m.mu.Lock()
	m.pool = pool
	now := m.now().UTC()
	m.mu.Unlock()

	_, _ = pool.Exec(ctx, `DELETE FROM run_token_revocations WHERE expires_at <= $1`, now)

	rows, err := pool.Query(ctx, `
		SELECT kind, target_id, cutoff_ns, expires_at
		FROM run_token_revocations
		WHERE expires_at > $1
	`, now)
	if err != nil {
		return fmt.Errorf("gateway: load run_token_revocations: %w", err)
	}
	defer rows.Close()

	m.mu.Lock()
	defer m.mu.Unlock()
	for rows.Next() {
		var (
			kind      string
			targetID  string
			cutoffNS  int64
			expiresAt time.Time
		)
		if err := rows.Scan(&kind, &targetID, &cutoffNS, &expiresAt); err != nil {
			return fmt.Errorf("gateway: scan run_token_revocations: %w", err)
		}
		targetID = strings.TrimSpace(targetID)
		if targetID == "" {
			continue
		}
		switch kind {
		case "run":
			if cur, ok := m.revokedRuns[targetID]; !ok || expiresAt.After(cur) {
				m.revokedRuns[targetID] = expiresAt.UTC()
			}
		case "user":
			if cur, ok := m.revokedUsers[targetID]; !ok || cutoffNS > cur.cutoffNano {
				m.revokedUsers[targetID] = userRevocationEntry{
					cutoffNano: cutoffNS,
					expiresAt:  expiresAt.UTC(),
				}
			}
			if cutoffNS > m.lastNano {
				m.lastNano = cutoffNS
			}
		}
	}
	return rows.Err()
}

// SetControlBus wires an HA ControlBus so RevokeRun and RevokeUser broadcast EventRunRevoked
// and EventUserRevoked across peers, and incoming signals immediately revoke tokens locally without echo loops.
func (m *RunTokenManager) SetControlBus(bus *platformha.ControlBus) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.unsubHA != nil {
		m.unsubHA()
		m.unsubHA = nil
	}
	m.haBus = bus
	if bus != nil {
		unsubRun := bus.Subscribe(platformha.EventRunRevoked, func(_ context.Context, sig platformha.ControlSignal) {
			if strings.TrimSpace(sig.RunID) != "" {
				m.RevokeRunLocal(sig.RunID)
			}
		})
		unsubUser := bus.Subscribe(platformha.EventUserRevoked, func(_ context.Context, sig platformha.ControlSignal) {
			if strings.TrimSpace(sig.UserID) == "" {
				return
			}
			var payload struct {
				CutoffNS int64 `json:"cutoff_ns"`
			}
			if len(sig.Data) > 0 {
				_ = json.Unmarshal(sig.Data, &payload)
			}
			m.revokeUserLocalAt(sig.UserID, payload.CutoffNS)
		})
		m.unsubHA = func() {
			unsubRun()
			unsubUser()
		}
	}
	m.mu.Unlock()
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
// Always clamps ExpiresAt <= now + MaxRunTokenTTL even when pre-populated on claims.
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
	maxExp := now.Add(MaxRunTokenTTL).Unix()
	if claims.ExpiresAt <= 0 {
		claims.ExpiresAt = now.Add(ttl).Unix()
	}
	if claims.ExpiresAt > maxExp {
		claims.ExpiresAt = maxExp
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
	dot1 := strings.IndexByte(token, '.')
	if dot1 != len(runTokenPrefix) || token[:dot1] != runTokenPrefix {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	dot2 := strings.LastIndexByte(token, '.')
	if dot2 <= dot1+1 || dot2 >= len(token)-1 {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	payloadB64 := token[dot1+1 : dot2]
	if strings.IndexByte(payloadB64, '.') >= 0 {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}
	sigB64 := token[dot2+1:]

	var sigBuf [64]byte
	var sig []byte
	if decLen := base64.RawURLEncoding.DecodedLen(len(sigB64)); decLen <= len(sigBuf) {
		n, err := base64.RawURLEncoding.Decode(sigBuf[:decLen], []byte(sigB64))
		if err != nil {
			return RunTokenClaims{}, ErrRunTokenInvalid
		}
		sig = sigBuf[:n]
	} else {
		var err error
		sig, err = base64.RawURLEncoding.DecodeString(sigB64)
		if err != nil {
			return RunTokenClaims{}, ErrRunTokenInvalid
		}
	}

	if !m.vault.HMACVerify(platformcrypto.DomainRunToken, []byte(token[:dot2]), sig) {
		return RunTokenClaims{}, ErrRunTokenInvalid
	}

	var payloadBuf [512]byte
	var payloadJSON []byte
	if decLen := base64.RawURLEncoding.DecodedLen(len(payloadB64)); decLen <= len(payloadBuf) {
		n, err := base64.RawURLEncoding.Decode(payloadBuf[:decLen], []byte(payloadB64))
		if err != nil {
			return RunTokenClaims{}, ErrRunTokenInvalid
		}
		payloadJSON = payloadBuf[:n]
	} else {
		var err error
		payloadJSON, err = base64.RawURLEncoding.DecodeString(payloadB64)
		if err != nil {
			return RunTokenClaims{}, ErrRunTokenInvalid
		}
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
	var (
		runUntil    time.Time
		runRevoked  bool
		userEntry   userRevocationEntry
		userRevoked bool
	)
	if len(m.revokedRuns) > 0 {
		runUntil, runRevoked = m.revokedRuns[claims.RunID]
	}
	if len(m.revokedUsers) > 0 && claims.UserID != "" {
		userEntry, userRevoked = m.revokedUsers[claims.UserID]
	}
	m.mu.RUnlock()

	if claims.ExpiresAt <= now.Unix() {
		return RunTokenClaims{}, ErrRunTokenExpired
	}
	if runRevoked && !now.After(runUntil) {
		return RunTokenClaims{}, ErrRunTokenRevoked
	}
	if userRevoked && claims.UserID != "" && !now.After(userEntry.expiresAt) {
		tokenNano := claims.IssuedAtNano
		if tokenNano == 0 {
			tokenNano = time.Unix(claims.IssuedAt, 0).UnixNano()
		}
		if tokenNano <= userEntry.cutoffNano {
			return RunTokenClaims{}, ErrRunTokenRevoked
		}
	}

	return claims, nil
}

// RevokeRunLocal immediately revokes runID in local memory without broadcasting over HA.
func (m *RunTokenManager) RevokeRunLocal(runID string) {
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return
	}
	m.mu.Lock()
	now := m.now().UTC()
	m.revokedRuns[runID] = now.Add(MaxRunTokenTTL)
	m.gcLocked(now)
	m.mu.Unlock()
}

// RevokeRun immediately revokes a run_id in memory (effective in <=1ms), persists the
// revocation watermark when a PG pool is attached, and broadcasts EventRunRevoked over HA.
func (m *RunTokenManager) RevokeRun(runID string) {
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return
	}
	m.mu.Lock()
	now := m.now().UTC()
	until := now.Add(MaxRunTokenTTL)
	m.revokedRuns[runID] = until
	m.gcLocked(now)
	pool := m.pool
	bus := m.haBus
	m.mu.Unlock()

	if pool != nil {
		pCtx, cancel := context.WithTimeout(context.Background(), revocationDBTimeout)
		if _, err := pool.Exec(pCtx, `
			INSERT INTO run_token_revocations (kind, target_id, cutoff_ns, expires_at)
			VALUES ('run', $1, 0, $2)
			ON CONFLICT (kind, target_id) DO UPDATE SET expires_at = GREATEST(run_token_revocations.expires_at, EXCLUDED.expires_at)
		`, runID, until); err != nil {
			slog.Warn("gateway failed to persist run token revocation", "run_id", runID, "error", err)
		}
		cancel()
	}
	if bus != nil {
		bCtx, cancel := context.WithTimeout(context.Background(), revocationDBTimeout)
		if err := bus.Publish(bCtx, platformha.ControlSignal{
			Type:  platformha.EventRunRevoked,
			RunID: runID,
		}); err != nil {
			slog.Warn("gateway failed to broadcast run_revoked signal", "run_id", runID, "error", err)
		}
		cancel()
	}
}

// RevokeUserLocal immediately revokes all currently issued tokens for userID in local memory
// without persisting to PostgreSQL or broadcasting over HA.
func (m *RunTokenManager) RevokeUserLocal(userID string) {
	m.revokeUserLocalAt(userID, 0)
}

func (m *RunTokenManager) revokeUserLocalAt(userID string, remoteCutoffNano int64) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}
	m.mu.Lock()
	now := m.now().UTC()
	ns := now.UnixNano()
	if ns < m.lastNano {
		ns = m.lastNano
	}
	if remoteCutoffNano > ns {
		ns = remoteCutoffNano
	}
	if cur, ok := m.revokedUsers[userID]; ok && cur.cutoffNano > ns {
		ns = cur.cutoffNano
	}
	if ns > m.lastNano {
		m.lastNano = ns
	}
	until := now.Add(MaxRunTokenTTL)
	if cur, ok := m.revokedUsers[userID]; ok && cur.expiresAt.After(until) {
		until = cur.expiresAt
	}
	m.revokedUsers[userID] = userRevocationEntry{
		cutoffNano: ns,
		expiresAt:  until,
	}
	m.gcLocked(now)
	m.mu.Unlock()
}

// RevokeUser immediately revokes all currently issued tokens for userID in memory (effective in <=1ms),
// persists the monotonic cutoff watermark when a PG pool is attached, and broadcasts EventUserRevoked over HA.
func (m *RunTokenManager) RevokeUser(userID string) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}
	m.mu.Lock()
	now := m.now().UTC()
	ns := now.UnixNano()
	if ns < m.lastNano {
		ns = m.lastNano
	}
	m.lastNano = ns
	until := now.Add(MaxRunTokenTTL)
	m.revokedUsers[userID] = userRevocationEntry{
		cutoffNano: ns,
		expiresAt:  until,
	}
	m.gcLocked(now)
	pool := m.pool
	bus := m.haBus
	m.mu.Unlock()

	if pool != nil {
		pCtx, cancel := context.WithTimeout(context.Background(), revocationDBTimeout)
		if _, err := pool.Exec(pCtx, `
			INSERT INTO run_token_revocations (kind, target_id, cutoff_ns, expires_at)
			VALUES ('user', $1, $2, $3)
			ON CONFLICT (kind, target_id) DO UPDATE SET
				cutoff_ns = GREATEST(run_token_revocations.cutoff_ns, EXCLUDED.cutoff_ns),
				expires_at = GREATEST(run_token_revocations.expires_at, EXCLUDED.expires_at)
		`, userID, ns, until); err != nil {
			slog.Warn("gateway failed to persist user token revocation", "user_id", userID, "error", err)
		}
		cancel()
	}
	if bus != nil {
		bCtx, cancel := context.WithTimeout(context.Background(), revocationDBTimeout)
		data := json.RawMessage(fmt.Sprintf(`{"cutoff_ns":%d}`, ns))
		if err := bus.Publish(bCtx, platformha.ControlSignal{
			Type:   platformha.EventUserRevoked,
			UserID: userID,
			Data:   data,
		}); err != nil {
			slog.Warn("gateway failed to broadcast user_revoked signal", "user_id", userID, "error", err)
		}
		cancel()
	}
}

// IsRunRevoked reports whether runID is currently in the revocation table and unexpired.
func (m *RunTokenManager) IsRunRevoked(runID string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	until, ok := m.revokedRuns[strings.TrimSpace(runID)]
	return ok && !m.now().UTC().After(until)
}

func (m *RunTokenManager) gcLocked(now time.Time) {
	total := len(m.revokedRuns) + len(m.revokedUsers)
	if total <= 1024 && !m.lastGC.IsZero() && now.Sub(m.lastGC) < time.Minute {
		return
	}
	m.lastGC = now
	for id, until := range m.revokedRuns {
		if now.After(until) {
			delete(m.revokedRuns, id)
		}
	}
	for uid, entry := range m.revokedUsers {
		if now.After(entry.expiresAt) {
			delete(m.revokedUsers, uid)
		}
	}
}

// WriteTokenFile atomically writes token to path with strict 0600 permissions (tmp + rename),
// supporting hot rotation for pi's `"apiKey": "!cat /run/fdbase/token"` without partial reads.
func WriteTokenFile(path, token string) error {
	return writeTokenFileWithMode(path, token, 0o700, 0o600, -1)
}

// ClearTokenFile atomically replaces the token file with an empty 0600 file so Warm idle
// agent workers hold zero valid credentials on disk.
func ClearTokenFile(path string) error {
	return WriteTokenFile(path, "")
}

// WriteTokenFileForAgent atomically writes token to path with group-scoped 0750 dir / 0640 file
// permissions (and best-effort chgrp to agentGID when > 0) so fdbased (UID 10001) owns the file
// while fdbase-agent (GID 10002) can read it and world has zero access.
func WriteTokenFileForAgent(path, token string, agentGID int) error {
	return writeTokenFileWithMode(path, token, 0o750, 0o640, agentGID)
}

// ClearTokenFileForAgent atomically replaces a group-scoped agent token file with an empty 0640 file.
func ClearTokenFileForAgent(path string, agentGID int) error {
	return WriteTokenFileForAgent(path, "", agentGID)
}

func writeTokenFileWithMode(path, token string, dirMode, fileMode os.FileMode, groupGID int) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return errors.New("gateway: token file path is required")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return fmt.Errorf("gateway: create token dir: %w", err)
	}
	_ = os.Chmod(dir, dirMode)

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

	if err := tmp.Chmod(fileMode); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("gateway: chmod temp token file: %w", err)
	}
	if groupGID > 0 {
		_ = os.Chown(tmpPath, -1, groupGID)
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
	if err := os.Chmod(tmpPath, fileMode); err != nil {
		return fmt.Errorf("gateway: enforce %04o on temp token file: %w", fileMode, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("gateway: atomic rename token file: %w", err)
	}
	cleanup = false
	return nil
}
