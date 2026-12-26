package auth

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	MaxPasswordLength       = 128
	generatedTempPassLength = 16
	tempPasswordAlphabet    = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
)

// GenerateTemporaryPassword generates a CSPRNG 16-character temporary password.
func GenerateTemporaryPassword() (string, error) {
	maxIdx := big.NewInt(int64(len(tempPasswordAlphabet)))
	out := make([]byte, generatedTempPassLength)
	for i := range out {
		n, err := rand.Int(rand.Reader, maxIdx)
		if err != nil {
			return "", fmt.Errorf("auth: generate temporary password: %w", err)
		}
		out[i] = tempPasswordAlphabet[n.Int64()]
	}
	return string(out), nil
}

// ChangePassword verifies current_password, updates the Argon2id hash, clears must_change_password,
// bumps auth_version, rotates the current session token (keeping the caller logged in), and optionally
// revokes sibling sessions and API tokens.
func (s *Service) ChangePassword(ctx context.Context, userID, currentSessionID, ip, userAgent string, in ChangePasswordInput) (ChangePasswordResult, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return ChangePasswordResult{}, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	if len(in.NewPassword) < MinPasswordLength || len(in.NewPassword) > MaxPasswordLength {
		return ChangePasswordResult{}, fmt.Errorf("%w: new_password must be %d-%d characters", ErrInvalidInput, MinPasswordLength, MaxPasswordLength)
	}
	if in.CurrentPassword == "" {
		return ChangePasswordResult{}, fmt.Errorf("%w: current_password is required", ErrInvalidInput)
	}
	if in.NewPassword == in.CurrentPassword {
		return ChangePasswordResult{}, fmt.Errorf("%w: new_password must differ from current_password", ErrInvalidInput)
	}

	acctKey := "pw:" + userID
	if s.rateLimiter != nil {
		if allowed, retryAfter := s.rateLimiter.Allow(ip, acctKey); !allowed {
			return ChangePasswordResult{}, &RateLimitError{
				RetryAfter: retryAfter,
				Message:    "too many password change attempts, please retry later",
			}
		}
	}

	var (
		orgID        string
		status       string
		passwordHash *string
	)
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, status, password_hash
		FROM users
		WHERE id = $1
	`, userID).Scan(&orgID, &status, &passwordHash); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ChangePasswordResult{}, ErrNotFound
		}
		return ChangePasswordResult{}, fmt.Errorf("auth: lookup user for change password: %w", err)
	}
	if status != StatusActive {
		return ChangePasswordResult{}, ErrUserDisabled
	}
	if passwordHash == nil || *passwordHash == "" {
		return ChangePasswordResult{}, ErrPasswordNotConfigured
	}

	ok, err := s.verifyPassword(ctx, in.CurrentPassword, *passwordHash)
	if err != nil {
		if errors.Is(err, crypto.ErrInvalidPasswordPHC) || errors.Is(err, crypto.ErrEmptyPassword) {
			if s.rateLimiter != nil {
				s.rateLimiter.RecordFailure(acctKey)
			}
			return ChangePasswordResult{}, ErrInvalidCredentials
		}
		return ChangePasswordResult{}, fmt.Errorf("auth: verify current password: %w", err)
	}
	if !ok {
		if s.rateLimiter != nil {
			s.rateLimiter.RecordFailure(acctKey)
		}
		return ChangePasswordResult{}, ErrInvalidCredentials
	}
	if s.rateLimiter != nil {
		s.rateLimiter.RecordSuccess(acctKey)
	}

	newHash, err := s.hashPassword(ctx, in.NewPassword)
	if err != nil {
		return ChangePasswordResult{}, fmt.Errorf("auth: hash new password: %w", err)
	}

	rawToken, tokenHash, err := generateOpaqueToken("")
	if err != nil {
		return ChangePasswordResult{}, fmt.Errorf("auth: generate rotated session token: %w", err)
	}

	revokeOther := true
	if in.RevokeOtherSessions != nil {
		revokeOther = *in.RevokeOtherSessions
	}
	revokeTokensAndNodes := false
	if in.RevokeTokensAndNodes != nil {
		revokeTokensAndNodes = *in.RevokeTokensAndNodes
	}

	now := s.now()
	expiresAt := now.Add(s.sessionTTL)
	ipVal := parseNullableIP(ip)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ChangePasswordResult{}, fmt.Errorf("auth: begin change password tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var newAuthVersion int
	if err := tx.QueryRow(ctx, `
		UPDATE users
		SET password_hash = $2,
			must_change_password = false,
			auth_version = auth_version + 1,
			updated_at = $3
		WHERE id = $1 AND status = 'active'
		RETURNING auth_version
	`, userID, newHash, now).Scan(&newAuthVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ChangePasswordResult{}, ErrUserDisabled
		}
		return ChangePasswordResult{}, fmt.Errorf("auth: update password hash: %w", err)
	}

	rotatedSessionID := strings.TrimSpace(currentSessionID)
	rotated := false
	if rotatedSessionID != "" {
		tag, err := tx.Exec(ctx, `
			UPDATE auth_sessions
			SET token_hash = $2,
				expires_at = $3,
				last_seen_at = $4
			WHERE id = $1 AND user_id = $5 AND revoked_at IS NULL
		`, rotatedSessionID, tokenHash, expiresAt, now, userID)
		if err != nil {
			return ChangePasswordResult{}, fmt.Errorf("auth: rotate session token: %w", err)
		}
		rotated = tag.RowsAffected() > 0
	}
	if !rotated {
		if err := tx.QueryRow(ctx, `
			INSERT INTO auth_sessions (user_id, token_hash, ip_addr, user_agent, expires_at, last_seen_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $6)
			RETURNING id::text
		`, userID, tokenHash, ipVal, strings.TrimSpace(userAgent), expiresAt, now).Scan(&rotatedSessionID); err != nil {
			return ChangePasswordResult{}, fmt.Errorf("auth: insert rotated session: %w", err)
		}
	}

	revokedSessions := 0
	if revokeOther {
		tag, err := tx.Exec(ctx, `
			UPDATE auth_sessions
			SET revoked_at = $2
			WHERE user_id = $1 AND id <> $3 AND revoked_at IS NULL
		`, userID, now, rotatedSessionID)
		if err != nil {
			return ChangePasswordResult{}, fmt.Errorf("auth: revoke sibling sessions: %w", err)
		}
		revokedSessions = int(tag.RowsAffected())
	}

	revokedTokens := 0
	if revokeTokensAndNodes {
		tag, err := tx.Exec(ctx, `
			UPDATE api_tokens
			SET revoked_at = $2
			WHERE user_id = $1 AND revoked_at IS NULL
		`, userID, now)
		if err != nil {
			return ChangePasswordResult{}, fmt.Errorf("auth: revoke user api tokens: %w", err)
		}
		revokedTokens = int(tag.RowsAffected())
	}

	if err := tx.Commit(ctx); err != nil {
		return ChangePasswordResult{}, fmt.Errorf("auth: commit change password tx: %w", err)
	}
	s.InvalidateUser(userID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  orgID,
		UserID: userID,
	})

	if revokeTokensAndNodes && s.bus != nil {
		payload, _ := json.Marshal(AuthRevokedPayload{
			UserID:      userID,
			OrgID:       orgID,
			AuthVersion: newAuthVersion,
			RevokedBy:   userID,
			Reason:      "password_changed_emergency",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeAuthRevoked,
			Source:     "fdbase/core/auth",
			OrgID:      orgID,
			SubjectURI: "fdb://org/auth/user/" + userID,
			Time:       now,
			Data:       payload,
		})
	}

	return ChangePasswordResult{
		SessionID:         rotatedSessionID,
		SessionToken:      rawToken,
		SessionExpiresAt:  expiresAt,
		RevokedSessions:   revokedSessions,
		RevokedTokens:     revokedTokens,
		AuthVersion:       newAuthVersion,
		RevokeNodesNeeded: revokeTokensAndNodes,
	}, nil
}

// AdminResetPassword lets an Owner/Admin reset another user's password in the same organization.
// Admin cannot reset Owner; self-reset is forbidden. All active sessions are revoked and auth.revoked is emitted.
func (s *Service) AdminResetPassword(ctx context.Context, actor User, targetUserID string, in AdminResetPasswordInput) (AdminResetPasswordResult, error) {
	if actor.Status != StatusActive {
		return AdminResetPasswordResult{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: only owner or admin may reset passwords", ErrForbidden)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}
	if actor.ID == targetUserID {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: use POST /api/v1/auth/password to change your own password", ErrInvalidInput)
	}

	rawPass := in.NewPassword
	tempPass := ""
	if rawPass == "" {
		gen, err := GenerateTemporaryPassword()
		if err != nil {
			return AdminResetPasswordResult{}, err
		}
		rawPass = gen
		tempPass = gen
	} else if len(rawPass) < MinPasswordLength || len(rawPass) > MaxPasswordLength {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: new_password must be %d-%d characters", ErrInvalidInput, MinPasswordLength, MaxPasswordLength)
	}

	requireChange := true
	if in.RequireChange != nil {
		requireChange = *in.RequireChange
	}

	// Pre-check permissions before spending Argon2id budget.
	var (
		targetOrgID string
		targetRole  string
	)
	if err := s.pool.QueryRow(ctx, `SELECT org_id::text, role FROM users WHERE id = $1`, targetUserID).Scan(&targetOrgID, &targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AdminResetPasswordResult{}, ErrNotFound
		}
		return AdminResetPasswordResult{}, fmt.Errorf("auth: lookup target user: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return AdminResetPasswordResult{}, ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: admin cannot reset owner password", ErrForbidden)
	}

	newHash, err := s.hashPassword(ctx, rawPass)
	if err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: hash reset password: %w", err)
	}

	now := s.now()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: begin admin reset password tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Re-verify under row lock.
	if err := tx.QueryRow(ctx, `SELECT org_id::text, role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetOrgID, &targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AdminResetPasswordResult{}, ErrNotFound
		}
		return AdminResetPasswordResult{}, fmt.Errorf("auth: lock target user: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return AdminResetPasswordResult{}, ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return AdminResetPasswordResult{}, fmt.Errorf("%w: admin cannot reset owner password", ErrForbidden)
	}

	var updated User
	if err := scanUser(tx.QueryRow(ctx, `
		UPDATE users
		SET password_hash = $2,
			must_change_password = $3,
			auth_version = auth_version + 1,
			updated_at = $4
		WHERE id = $1
		RETURNING `+userSelectCols+`
	`, targetUserID, newHash, requireChange, now), &updated); err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: update target user password: %w", err)
	}

	tag, err := tx.Exec(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, targetUserID, now)
	if err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: revoke target user sessions: %w", err)
	}
	revokedSessions := int(tag.RowsAffected())

	tokTag, err := tx.Exec(ctx, `
		UPDATE api_tokens
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, targetUserID, now)
	if err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: revoke target user api tokens: %w", err)
	}
	revokedTokens := int(tokTag.RowsAffected())

	if err := tx.Commit(ctx); err != nil {
		return AdminResetPasswordResult{}, fmt.Errorf("auth: commit admin reset password tx: %w", err)
	}
	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})

	if s.bus != nil {
		payload, _ := json.Marshal(AuthRevokedPayload{
			UserID:      targetUserID,
			OrgID:       targetOrgID,
			AuthVersion: updated.AuthVersion,
			RevokedBy:   actor.ID,
			Reason:      "password_reset_by_admin",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeAuthRevoked,
			Source:     "fdbase/core/auth",
			OrgID:      targetOrgID,
			SubjectURI: "fdb://org/auth/user/" + targetUserID,
			Time:       now,
			Data:       payload,
		})
	}

	return AdminResetPasswordResult{
		User:               updated,
		TemporaryPassword:  tempPass,
		MustChangePassword: updated.MustChangePassword,
		RevokedSessions:    revokedSessions,
		RevokedTokens:      revokedTokens,
	}, nil
}

// EnableUser re-enables a disabled user in the same organization (owner/admin only).
func (s *Service) EnableUser(ctx context.Context, actor User, targetUserID string) (User, error) {
	if actor.Status != StatusActive {
		return User{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return User{}, fmt.Errorf("%w: only owner or admin may enable users", ErrForbidden)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return User{}, fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}

	now := s.now()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, fmt.Errorf("auth: begin enable user tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var targetOrgID, targetRole string
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, role
		FROM users
		WHERE id = $1
		FOR UPDATE
	`, targetUserID).Scan(&targetOrgID, &targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("auth: lock target user: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return User{}, ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return User{}, fmt.Errorf("%w: admin cannot modify owner", ErrForbidden)
	}

	var updated User
	if err := scanUser(tx.QueryRow(ctx, `
		UPDATE users
		SET status = 'active', updated_at = $2
		WHERE id = $1
		RETURNING `+userSelectCols+`
	`, targetUserID, now), &updated); err != nil {
		return User{}, fmt.Errorf("auth: enable user record: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return User{}, fmt.Errorf("auth: commit enable user tx: %w", err)
	}
	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})
	return updated, nil
}

// UpdateUserProfile updates the authenticated user's display_name, locale, and timezone.
func (s *Service) UpdateUserProfile(ctx context.Context, userID string, in UpdateProfileInput) (User, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return User{}, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}

	var (
		displayNamePtr *string
		localePtr      *string
		timezonePtr    *string
	)
	if in.DisplayName != nil {
		v := strings.TrimSpace(*in.DisplayName)
		if v == "" {
			return User{}, fmt.Errorf("%w: display_name cannot be empty", ErrInvalidInput)
		}
		if len(v) > 120 {
			return User{}, fmt.Errorf("%w: display_name is too long", ErrInvalidInput)
		}
		displayNamePtr = &v
	}
	if in.Locale != nil {
		v := strings.TrimSpace(*in.Locale)
		if v == "" {
			return User{}, fmt.Errorf("%w: locale cannot be empty", ErrInvalidInput)
		}
		localePtr = &v
	}
	if in.Timezone != nil {
		v := strings.TrimSpace(*in.Timezone)
		if v == "" {
			return User{}, fmt.Errorf("%w: timezone cannot be empty", ErrInvalidInput)
		}
		if _, err := time.LoadLocation(v); err != nil {
			return User{}, fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, v)
		}
		timezonePtr = &v
	}

	var updated User
	err := scanUser(s.pool.QueryRow(ctx, `
		UPDATE users
		SET display_name = COALESCE($2, display_name),
			locale       = COALESCE($3, locale),
			timezone     = COALESCE($4, timezone),
			updated_at   = $5
		WHERE id = $1
		RETURNING `+userSelectCols+`
	`, userID, displayNamePtr, localePtr, timezonePtr, s.now()), &updated)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, mapPGError("update user profile", err)
	}
	s.InvalidateUser(userID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  updated.OrgID,
		UserID: userID,
	})
	return updated, nil
}

// ListSessions returns active (non-revoked, non-expired) interactive sessions for userID.
func (s *Service) ListSessions(ctx context.Context, userID, currentSessionID string) ([]SessionInfo, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return nil, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	now := s.now()
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, COALESCE(host(ip_addr), ''), COALESCE(user_agent, ''), created_at, last_seen_at, expires_at
		FROM auth_sessions
		WHERE user_id = $1
		  AND revoked_at IS NULL
		  AND expires_at > $2
		ORDER BY last_seen_at DESC
	`, userID, now)
	if err != nil {
		return nil, fmt.Errorf("auth: list sessions: %w", err)
	}
	defer rows.Close()

	items := make([]SessionInfo, 0)
	for rows.Next() {
		var si SessionInfo
		if err := rows.Scan(&si.ID, &si.IPAddr, &si.UserAgent, &si.CreatedAt, &si.LastSeenAt, &si.ExpiresAt); err != nil {
			return nil, fmt.Errorf("auth: scan session: %w", err)
		}
		si.Current = currentSessionID != "" && si.ID == currentSessionID
		si.ClientKind, si.ClientLabel = summarizeUserAgent(si.UserAgent)
		items = append(items, si)
	}
	return items, rows.Err()
}

// RevokeSession revokes a single session owned by actor (or any non-owner user in actor's org for admin,
// or any user in actor's org for owner). Returns the owner userID of the revoked session.
func (s *Service) RevokeSession(ctx context.Context, actor User, sessionID string) (string, error) {
	if _, err := uuid.Parse(sessionID); err != nil {
		return "", fmt.Errorf("%w: invalid session_id", ErrInvalidInput)
	}
	var ownerID, orgID, ownerRole string
	err := s.pool.QueryRow(ctx, `
		SELECT s.user_id::text, u.org_id::text, u.role
		FROM auth_sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.id = $1
	`, sessionID).Scan(&ownerID, &orgID, &ownerRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("auth: lookup session: %w", err)
	}
	if orgID != actor.OrgID {
		return "", ErrForbidden
	}
	if ownerID != actor.ID {
		if actor.Role != RoleOwner && actor.Role != RoleAdmin {
			return "", ErrForbidden
		}
		if ownerRole == RoleOwner && actor.Role != RoleOwner {
			return "", fmt.Errorf("%w: admin cannot revoke owner session", ErrForbidden)
		}
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE id = $1 AND revoked_at IS NULL
	`, sessionID, s.now()); err != nil {
		return "", fmt.Errorf("auth: revoke session by id: %w", err)
	}
	if s.cache != nil {
		s.cache.InvalidateSessionID(sessionID)
	}
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:      "session",
		OrgID:     orgID,
		UserID:    ownerID,
		SessionID: sessionID,
	})
	return ownerID, nil
}

// RevokeOtherSessions revokes all active sessions for userID except currentSessionID.
func (s *Service) RevokeOtherSessions(ctx context.Context, userID, currentSessionID string) (int, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return 0, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	now := s.now()
	var (
		tag interface{ RowsAffected() int64 }
		err error
	)
	if strings.TrimSpace(currentSessionID) != "" {
		tag, err = s.pool.Exec(ctx, `
			UPDATE auth_sessions
			SET revoked_at = $2
			WHERE user_id = $1 AND id <> $3 AND revoked_at IS NULL
		`, userID, now, currentSessionID)
	} else {
		tag, err = s.pool.Exec(ctx, `
			UPDATE auth_sessions
			SET revoked_at = $2
			WHERE user_id = $1 AND revoked_at IS NULL
		`, userID, now)
	}
	if err != nil {
		return 0, fmt.Errorf("auth: revoke other sessions: %w", err)
	}
	s.InvalidateUser(userID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		UserID: userID,
	})
	return int(tag.RowsAffected()), nil
}

// ListOrgSessions returns active interactive sessions across orgID, optionally filtered by userIDFilter.
// Never exposes token_hash or raw session tokens.
func (s *Service) ListOrgSessions(ctx context.Context, orgID, userIDFilter, currentSessionID string, limit int) ([]OrgSessionInfo, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	userIDFilter = strings.TrimSpace(userIDFilter)
	if userIDFilter != "" {
		if _, err := uuid.Parse(userIDFilter); err != nil {
			return nil, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
		}
	}
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	now := s.now()

	var (
		rows pgx.Rows
		err  error
	)
	if userIDFilter != "" {
		rows, err = s.pool.Query(ctx, `
			SELECT
				s.id::text, u.id::text, u.username, u.display_name, COALESCE(u.email, ''), u.role,
				COALESCE(host(s.ip_addr), ''), COALESCE(s.user_agent, ''),
				s.created_at, s.last_seen_at, s.expires_at
			FROM auth_sessions s
			JOIN users u ON u.id = s.user_id
			WHERE u.org_id = $1::uuid
			  AND u.id = $2::uuid
			  AND s.revoked_at IS NULL
			  AND s.expires_at > $3
			ORDER BY s.last_seen_at DESC
			LIMIT $4
		`, orgID, userIDFilter, now, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT
				s.id::text, u.id::text, u.username, u.display_name, COALESCE(u.email, ''), u.role,
				COALESCE(host(s.ip_addr), ''), COALESCE(s.user_agent, ''),
				s.created_at, s.last_seen_at, s.expires_at
			FROM auth_sessions s
			JOIN users u ON u.id = s.user_id
			WHERE u.org_id = $1::uuid
			  AND s.revoked_at IS NULL
			  AND s.expires_at > $2
			ORDER BY s.last_seen_at DESC
			LIMIT $3
		`, orgID, now, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("auth: list org sessions: %w", err)
	}
	defer rows.Close()

	items := make([]OrgSessionInfo, 0)
	for rows.Next() {
		var si OrgSessionInfo
		if err := rows.Scan(
			&si.ID, &si.UserID, &si.Username, &si.DisplayName, &si.Email, &si.Role,
			&si.IPAddr, &si.UserAgent, &si.CreatedAt, &si.LastSeenAt, &si.ExpiresAt,
		); err != nil {
			return nil, fmt.Errorf("auth: scan org session: %w", err)
		}
		si.Current = currentSessionID != "" && si.ID == currentSessionID
		si.ClientKind, si.ClientLabel = summarizeUserAgent(si.UserAgent)
		items = append(items, si)
	}
	return items, rows.Err()
}

// AdminRevokeAllUserSessions revokes all active interactive sessions for targetUserID within actor's organization.
// Admin cannot revoke an owner's sessions.
func (s *Service) AdminRevokeAllUserSessions(ctx context.Context, actor User, targetUserID string) (int, error) {
	if actor.Status != StatusActive {
		return 0, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return 0, fmt.Errorf("%w: only owner or admin may revoke user sessions", ErrForbidden)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return 0, fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}

	var targetOrgID, targetRole string
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, role FROM users WHERE id = $1
	`, targetUserID).Scan(&targetOrgID, &targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrNotFound
		}
		return 0, fmt.Errorf("auth: lookup target user for session revoke: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return 0, ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return 0, fmt.Errorf("%w: admin cannot revoke owner sessions", ErrForbidden)
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, targetUserID, s.now())
	if err != nil {
		return 0, fmt.Errorf("auth: revoke all user sessions: %w", err)
	}
	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})
	return int(tag.RowsAffected()), nil
}

// CreateSessionForUser validates that userID is active and mints a fresh interactive auth_sessions row.
func (s *Service) CreateSessionForUser(ctx context.Context, userID, ip, userAgent string) (LoginResult, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return LoginResult{}, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}

	var (
		user    User
		org     Organization
		rawABAC []byte
	)
	err := s.pool.QueryRow(ctx, `
		SELECT
			`+userSelectColsAliased+`,
			o.id::text, o.slug, o.name, o.mode, o.base_currency, o.default_locale, o.default_timezone,
			o.settings, o.created_at, o.updated_at
		FROM users u
		JOIN organizations o ON o.id = u.org_id
		WHERE u.id = $1
		LIMIT 1
	`, userID).Scan(
		&user.ID, &user.OrgID, &user.DepartmentID, &user.Username, &user.Email, &user.DisplayName,
		&user.Role, &user.Locale, &user.Timezone, &user.Status, &user.AuthVersion,
		&user.MustChangePassword, &user.HasPassword, &user.Preferences, &rawABAC,
		&user.MonthlyBudgetCents, &user.CreatedAt, &user.UpdatedAt,
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency, &org.DefaultLocale, &org.DefaultTimezone,
		&org.Settings, &org.CreatedAt, &org.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return LoginResult{}, ErrNotFound
		}
		return LoginResult{}, fmt.Errorf("auth: lookup user for session: %w", err)
	}
	applyUserABACBytes(&user, rawABAC)
	if user.Status != StatusActive {
		return LoginResult{}, ErrUserDisabled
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

// CreatePairCode issues a 120s single-use 128+-bit pair_code bound to user and canonical origin.
func (s *Service) CreatePairCode(ctx context.Context, user User, origin string) (string, time.Time, error) {
	if user.Status != StatusActive {
		return "", time.Time{}, ErrUserDisabled
	}
	return s.CreateChallenge(ctx, CreateChallengeInput{
		Kind:   ChallengeKindPairCode,
		OrgID:  user.OrgID,
		UserID: user.ID,
		Origin: strings.TrimRight(strings.TrimSpace(origin), "/"),
		TTL:    DefaultPairCodeTTL,
	})
}

// PreviewPairCode performs a non-consuming read of a pair_code so Desktop confirm-pair can display
// the exact target org and @username before human approval (anti-login-CSRF).
func (s *Service) PreviewPairCode(ctx context.Context, rawCode string) (PairCodePreview, error) {
	ch, err := s.PeekChallenge(ctx, ChallengeKindPairCode, rawCode)
	if err != nil {
		return PairCodePreview{}, err
	}
	if ch.UserID == "" {
		return PairCodePreview{}, ErrInvalidChallenge
	}
	var preview PairCodePreview
	var status string
	if err := s.pool.QueryRow(ctx, `
		SELECT o.name, u.username, u.display_name, u.status
		FROM users u
		JOIN organizations o ON o.id = u.org_id
		WHERE u.id = $1
	`, ch.UserID).Scan(&preview.OrgName, &preview.Username, &preview.DisplayName, &status); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return PairCodePreview{}, ErrInvalidChallenge
		}
		return PairCodePreview{}, fmt.Errorf("auth: preview pair code user: %w", err)
	}
	if status != StatusActive {
		return PairCodePreview{}, ErrUserDisabled
	}
	preview.Origin = ch.Origin
	preview.ExpiresAt = ch.ExpiresAt
	return preview, nil
}

// RedeemPairCode atomically consumes a pair_code and creates a fresh interactive session.
func (s *Service) RedeemPairCode(ctx context.Context, rawCode, ip, userAgent string) (LoginResult, error) {
	ch, err := s.ConsumeChallenge(ctx, ChallengeKindPairCode, rawCode, "")
	if err != nil {
		return LoginResult{}, err
	}
	if ch.UserID == "" {
		return LoginResult{}, ErrInvalidChallenge
	}
	return s.CreateSessionForUser(ctx, ch.UserID, ip, userAgent)
}

func orgAllowsPasswordLogin(org Organization) bool {
	if len(org.Settings) == 0 {
		return true
	}
	var settings map[string]any
	if json.Unmarshal(org.Settings, &settings) != nil {
		return true
	}
	if v, ok := settings["allow_password_login"].(bool); ok {
		return v
	}
	return true
}

// PasswordLoginEnabled reports whether password login is enabled for the default organization.
func (s *Service) PasswordLoginEnabled(ctx context.Context) bool {
	var raw json.RawMessage
	err := s.pool.QueryRow(ctx, `
		SELECT settings
		FROM organizations
		ORDER BY (slug = 'default') DESC, created_at ASC
		LIMIT 1
	`).Scan(&raw)
	if err != nil || len(raw) == 0 {
		return true
	}
	var settings map[string]any
	if json.Unmarshal(raw, &settings) != nil {
		return true
	}
	if v, ok := settings["allow_password_login"].(bool); ok {
		return v
	}
	return true
}

func summarizeUserAgent(ua string) (kind string, label string) {
	lower := strings.ToLower(ua)
	osLabel := "Unknown OS"
	switch {
	case strings.Contains(lower, "iphone") || strings.Contains(lower, "ipad"):
		osLabel = "iOS"
	case strings.Contains(lower, "android"):
		osLabel = "Android"
	case strings.Contains(lower, "mac os") || strings.Contains(lower, "macintosh") || strings.Contains(lower, "darwin"):
		osLabel = "macOS"
	case strings.Contains(lower, "windows"):
		osLabel = "Windows"
	case strings.Contains(lower, "linux"):
		osLabel = "Linux"
	}

	switch {
	case strings.Contains(lower, "fdbasedesktop") || strings.Contains(lower, "electron"):
		return "desktop", "FDBase Desktop · " + osLabel
	case strings.Contains(lower, "mobile") || osLabel == "iOS" || osLabel == "Android":
		return "mobile", "Mobile · " + osLabel
	case strings.Contains(lower, "edg/"):
		return "browser", "Edge · " + osLabel
	case strings.Contains(lower, "firefox/"):
		return "browser", "Firefox · " + osLabel
	case strings.Contains(lower, "chrome/") && !strings.Contains(lower, "edg/"):
		return "browser", "Chrome · " + osLabel
	case strings.Contains(lower, "safari/") && !strings.Contains(lower, "chrome/"):
		return "browser", "Safari · " + osLabel
	default:
		if strings.TrimSpace(ua) == "" {
			return "browser", "Unknown client"
		}
		return "browser", "Browser · " + osLabel
	}
}
