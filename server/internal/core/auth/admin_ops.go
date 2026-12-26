package auth

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
)

// AdminCLIResetPasswordParams configures a host-local break-glass password reset.
type AdminCLIResetPasswordParams struct {
	Username      string
	Owner         bool
	NewPassword   string
	ForceChange   bool
	Unlock        bool
	GeneratedPass bool
	ClusterSecret string
}

// AdminCLIResetPasswordResult summarizes the outcome of AdminResetPasswordPG.
type AdminCLIResetPasswordResult struct {
	UserID             string
	OrgID              string
	Username           string
	MustChangePassword bool
	RevokedSessions    int64
	RevokedTokens      int64
	Channel            string
}

// AdminResetPasswordPG resets a user's password directly in PostgreSQL, revokes all active
// sessions, API tokens, and personal compute nodes, bumps auth_version, and broadcasts an HA auth_revoked signal.
func AdminResetPasswordPG(ctx context.Context, pool *pgxpool.Pool, channel string, in AdminCLIResetPasswordParams) (AdminCLIResetPasswordResult, error) {
	opCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	var (
		userID   string
		orgID    string
		username string
	)
	var err error
	if in.Owner {
		err = pool.QueryRow(opCtx, `
			SELECT id::text, org_id::text, username
			FROM users
			WHERE role = 'owner'
			ORDER BY created_at ASC
			LIMIT 1
		`).Scan(&userID, &orgID, &username)
	} else {
		err = pool.QueryRow(opCtx, `
			SELECT id::text, org_id::text, username
			FROM users
			WHERE lower(username) = $1
			LIMIT 1
		`, strings.ToLower(strings.TrimSpace(in.Username))).Scan(&userID, &orgID, &username)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AdminCLIResetPasswordResult{}, fmt.Errorf("target user not found")
		}
		return AdminCLIResetPasswordResult{}, fmt.Errorf("lookup user: %w", err)
	}

	hash, err := platformcrypto.HashPassword(opCtx, in.NewPassword)
	if err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("hash password: %w", err)
	}

	now := time.Now().UTC()
	tx, err := pool.Begin(opCtx)
	if err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(opCtx) }()

	if _, err := tx.Exec(opCtx, `
		UPDATE users
		SET password_hash = $2,
			must_change_password = $3,
			auth_version = auth_version + 1,
			status = CASE WHEN $4 THEN 'active' ELSE status END,
			updated_at = $5
		WHERE id = $1
	`, userID, hash, in.ForceChange, in.Unlock, now); err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("update user password: %w", err)
	}

	sessTag, err := tx.Exec(opCtx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, userID, now)
	if err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("revoke sessions: %w", err)
	}

	tokTag, err := tx.Exec(opCtx, `
		UPDATE api_tokens
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, userID, now)
	if err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("revoke api tokens: %w", err)
	}

	// Best-effort wipe of personal compute_nodes tokens via platform/compute owner package.
	_ = compute.RevokeNodesByOwnerTx(opCtx, tx, userID, now)

	if err := tx.Commit(opCtx); err != nil {
		return AdminCLIResetPasswordResult{}, fmt.Errorf("commit tx: %w", err)
	}

	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = platformha.DefaultChannel
	}
	_ = NotifyAuthRevokedSignedPG(opCtx, pool, ch, orgID, userID, "password_reset_cli", in.ClusterSecret)

	return AdminCLIResetPasswordResult{
		UserID:             userID,
		OrgID:              orgID,
		Username:           username,
		MustChangePassword: in.ForceChange,
		RevokedSessions:    sessTag.RowsAffected(),
		RevokedTokens:      tokTag.RowsAffected(),
		Channel:            ch,
	}, nil
}

// AdminRevokeAllSessionsPG revokes active sessions and API tokens for a single user or all users, bumps
// auth_version, and broadcasts HA auth_revoked control signals via pg_notify.
func AdminRevokeAllSessionsPG(ctx context.Context, pool *pgxpool.Pool, channel, username string, all bool, clusterSecret ...string) (int64, int, string, error) {
	opCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	type userRef struct {
		id    string
		orgID string
	}
	var targets []userRef
	if all {
		rows, err := pool.Query(opCtx, `SELECT id::text, org_id::text FROM users`)
		if err != nil {
			return 0, 0, "", fmt.Errorf("list users: %w", err)
		}
		for rows.Next() {
			var u userRef
			if err := rows.Scan(&u.id, &u.orgID); err != nil {
				rows.Close()
				return 0, 0, "", err
			}
			targets = append(targets, u)
		}
		rows.Close()
	} else {
		var u userRef
		if err := pool.QueryRow(opCtx, `SELECT id::text, org_id::text FROM users WHERE lower(username) = $1 LIMIT 1`, username).Scan(&u.id, &u.orgID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return 0, 0, "", fmt.Errorf("user %q not found", username)
			}
			return 0, 0, "", fmt.Errorf("lookup user: %w", err)
		}
		targets = append(targets, u)
	}

	now := time.Now().UTC()
	tx, err := pool.Begin(opCtx)
	if err != nil {
		return 0, 0, "", fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(opCtx) }()

	var totalRevoked int64
	if all {
		tag, err := tx.Exec(opCtx, `UPDATE auth_sessions SET revoked_at = $1 WHERE revoked_at IS NULL`, now)
		if err != nil {
			return 0, 0, "", fmt.Errorf("revoke all sessions: %w", err)
		}
		totalRevoked = tag.RowsAffected()
		if _, err := tx.Exec(opCtx, `UPDATE api_tokens SET revoked_at = $1 WHERE revoked_at IS NULL`, now); err != nil {
			return 0, 0, "", fmt.Errorf("revoke all api tokens: %w", err)
		}
		if _, err := tx.Exec(opCtx, `UPDATE users SET auth_version = auth_version + 1, updated_at = $1`, now); err != nil {
			return 0, 0, "", fmt.Errorf("bump auth_version: %w", err)
		}
	} else {
		u := targets[0]
		tag, err := tx.Exec(opCtx, `UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL`, u.id, now)
		if err != nil {
			return 0, 0, "", fmt.Errorf("revoke user sessions: %w", err)
		}
		totalRevoked = tag.RowsAffected()
		if _, err := tx.Exec(opCtx, `UPDATE api_tokens SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL`, u.id, now); err != nil {
			return 0, 0, "", fmt.Errorf("revoke user api tokens: %w", err)
		}
		if _, err := tx.Exec(opCtx, `UPDATE users SET auth_version = auth_version + 1, updated_at = $2 WHERE id = $1`, u.id, now); err != nil {
			return 0, 0, "", fmt.Errorf("bump auth_version: %w", err)
		}
	}

	if err := tx.Commit(opCtx); err != nil {
		return 0, 0, "", fmt.Errorf("commit tx: %w", err)
	}

	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = platformha.DefaultChannel
	}
	secret := ""
	if len(clusterSecret) > 0 {
		secret = strings.TrimSpace(clusterSecret[0])
	}
	for _, u := range targets {
		_ = NotifyAuthRevokedSignedPG(opCtx, pool, ch, u.orgID, u.id, "admin_session_revoke", secret)
	}
	return totalRevoked, len(targets), ch, nil
}

// AdminEnablePasswordLoginPG re-enables password login across all organizations.
func AdminEnablePasswordLoginPG(ctx context.Context, pool *pgxpool.Pool) error {
	opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := pool.Exec(opCtx, `
		UPDATE organizations
		SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{allow_password_login}', 'true'::jsonb, true),
			updated_at = now()
	`)
	return err
}

// NotifyAuthRevokedPG sends an HA control signal over PG LISTEN/NOTIFY.
func NotifyAuthRevokedPG(ctx context.Context, pool *pgxpool.Pool, channel, orgID, userID, reason string) error {
	return NotifyAuthRevokedSignedPG(ctx, pool, channel, orgID, userID, reason, "")
}

// NotifyAuthRevokedSignedPG sends an HMAC-signed HA control signal over PG LISTEN/NOTIFY when clusterSecret is provided.
func NotifyAuthRevokedSignedPG(ctx context.Context, pool *pgxpool.Pool, channel, orgID, userID, reason, clusterSecret string) error {
	raw, err := platformha.ValidateAndEncodeSigned(platformha.ControlSignal{
		Type:   platformha.EventAuthRevoked,
		Origin: "fdbased-admin-cli",
		OrgID:  orgID,
		UserID: userID,
		Reason: reason,
	}, strings.TrimSpace(clusterSecret))
	if err != nil {
		return err
	}
	_, err = pool.Exec(ctx, `SELECT pg_notify($1, $2)`, channel, string(raw))
	return err
}

// LookupDefaultOrgIDPG returns the ID of the default (or earliest) organization.
func LookupDefaultOrgIDPG(ctx context.Context, pool *pgxpool.Pool) string {
	if pool == nil {
		return ""
	}
	var orgID string
	qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	_ = pool.QueryRow(qCtx, `SELECT id::text FROM organizations ORDER BY (slug = 'default') DESC, created_at ASC LIMIT 1`).Scan(&orgID)
	return orgID
}

// LookupPrimaryOrgIDPG returns the ID of the earliest created organization.
func LookupPrimaryOrgIDPG(ctx context.Context, pool *pgxpool.Pool) (string, error) {
	if pool == nil {
		return "", errors.New("database pool is required")
	}
	var orgID string
	err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID)
	return orgID, err
}
