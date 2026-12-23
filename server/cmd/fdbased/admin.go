package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func runAdminCLI(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printAdminUsage(stderr)
		return 2
	}
	switch args[0] {
	case "help", "-h", "--help":
		printAdminUsage(stdout)
		return 0
	case "reset-password":
		return runAdminResetPassword(ctx, args[1:], stdin, stdout, stderr)
	case "session":
		if len(args) < 2 || args[1] != "revoke-all" {
			fmt.Fprintln(stderr, "usage: fdbased admin session revoke-all --username <u> | --all")
			return 2
		}
		return runAdminSessionRevokeAll(ctx, args[2:], stdout, stderr)
	case "auth":
		if len(args) < 2 || args[1] != "enable-password-login" {
			fmt.Fprintln(stderr, "usage: fdbased admin auth enable-password-login")
			return 2
		}
		return runAdminEnablePasswordLogin(ctx, stdout, stderr)
	case "schema-status":
		return runAdminSchemaStatus(ctx, stdout, stderr)
	case "preflight":
		return runAdminPreflight(ctx, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "unknown admin subcommand: %s\n", args[0])
		printAdminUsage(stderr)
		return 2
	}
}

func printAdminUsage(w io.Writer) {
	fmt.Fprintln(w, `fdbased admin - Host-local break-glass & operations CLI

Usage:
  fdbased admin reset-password (--username <user> | --owner) [--generate | --password-stdin] [--no-force-change] [--unlock]
  fdbased admin session revoke-all (--username <user> | --all)
  fdbased admin auth enable-password-login
  fdbased admin schema-status
  fdbased admin preflight

Notes:
  - Connects directly to FDBASE_DATABASE_DIRECT_URL (or FDBASE_DATABASE_URL).
  - Broadcasts PG NOTIFY (auth_revoked) on FDBASE_CLUSTER_CHANNEL for instant live kickout without restarting fdbased.
  - Plaintext --password flags are intentionally disallowed to avoid process-list / shell-history leaks.`)
}

func openAdminDirectPGReadOnly(ctx context.Context) (*pgxpool.Pool, config.Config, error) {
	cfg := config.Load()
	dsn := cfg.EffectiveDirectDatabaseURL()
	if strings.TrimSpace(dsn) == "" {
		return nil, cfg, errors.New("FDBASE_DATABASE_DIRECT_URL or FDBASE_DATABASE_URL is required")
	}
	poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(poolCtx, dsn)
	if err != nil {
		return nil, cfg, fmt.Errorf("connect postgres: %w", err)
	}
	if err := pool.Ping(poolCtx); err != nil {
		pool.Close()
		return nil, cfg, fmt.Errorf("ping postgres: %w", err)
	}
	return pool, cfg, nil
}

func runAdminSchemaStatus(ctx context.Context, stdout, stderr io.Writer) int {
	pool, _, err := openAdminDirectPGReadOnly(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	opCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	report, err := storage.SchemaStatus(opCtx, pool)
	if err != nil {
		fmt.Fprintf(stderr, "error: schema-status: %v\n", err)
		return 1
	}
	b, _ := json.MarshalIndent(report, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
}

func runAdminPreflight(ctx context.Context, stdout, stderr io.Writer) int {
	pool, _, err := openAdminDirectPGReadOnly(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	opCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	report, err := storage.MigrateCheck(opCtx, pool, storage.MigrateCheckOptions{
		CurrentVersion:        config.Version,
		KnownModuleMigrations: knownBuiltinModuleMigrations(),
	})
	if err != nil {
		fmt.Fprintf(stderr, "error: preflight: %v\n", err)
		return 1
	}
	b, _ := json.MarshalIndent(report, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	if !report.OK {
		return 1
	}
	return 0
}

func openAdminPG(ctx context.Context) (*pgxpool.Pool, config.Config, error) {
	cfg := config.Load()
	dsn := cfg.EffectiveDirectDatabaseURL()
	if strings.TrimSpace(dsn) == "" {
		return nil, cfg, errors.New("FDBASE_DATABASE_DIRECT_URL or FDBASE_DATABASE_URL is required")
	}
	poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(poolCtx, dsn)
	if err != nil {
		return nil, cfg, fmt.Errorf("connect postgres: %w", err)
	}
	if err := pool.Ping(poolCtx); err != nil {
		pool.Close()
		return nil, cfg, fmt.Errorf("ping postgres: %w", err)
	}
	if err := storage.Migrate(poolCtx, pool); err != nil {
		pool.Close()
		return nil, cfg, fmt.Errorf("migrate postgres: %w", err)
	}
	return pool, cfg, nil
}

func runAdminResetPassword(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("admin reset-password", flag.ContinueOnError)
	fs.SetOutput(stderr)
	username := fs.String("username", "", "Target username")
	owner := fs.Bool("owner", false, "Target the organization owner account")
	generate := fs.Bool("generate", false, "Generate a 16-char CSPRNG temporary password")
	passwordStdin := fs.Bool("password-stdin", false, "Read new password from stdin")
	noForceChange := fs.Bool("no-force-change", false, "Do not require password change on next login")
	unlock := fs.Bool("unlock", false, "Re-enable the user account if currently disabled")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	targetUsername := strings.ToLower(strings.TrimSpace(*username))
	if !*owner && targetUsername == "" {
		fmt.Fprintln(stderr, "error: either --username <user> or --owner is required")
		return 2
	}
	if *owner && targetUsername != "" {
		fmt.Fprintln(stderr, "error: specify only one of --username or --owner")
		return 2
	}
	if *generate && *passwordStdin {
		fmt.Fprintln(stderr, "error: --generate and --password-stdin are mutually exclusive")
		return 2
	}

	var newPass string
	var generated bool
	switch {
	case *generate:
		p, err := auth.GenerateTemporaryPassword()
		if err != nil {
			fmt.Fprintf(stderr, "error: %v\n", err)
			return 1
		}
		newPass = p
		generated = true
	case *passwordStdin:
		r := bufio.NewReader(stdin)
		line, err := r.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			fmt.Fprintf(stderr, "error: read password from stdin: %v\n", err)
			return 1
		}
		newPass = strings.TrimRight(line, "\r\n")
	default:
		fmt.Fprintln(stderr, "error: specify --generate or --password-stdin")
		return 2
	}

	if len(newPass) < auth.MinPasswordLength || len(newPass) > auth.MaxPasswordLength {
		fmt.Fprintf(stderr, "error: password must be %d-%d characters\n", auth.MinPasswordLength, auth.MaxPasswordLength)
		return 2
	}

	pool, cfg, err := openAdminPG(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	res, err := adminResetPasswordPG(ctx, pool, cfg.ClusterChannel, adminResetPasswordParams{
		Username:      targetUsername,
		Owner:         *owner,
		NewPassword:   newPass,
		ForceChange:   !*noForceChange,
		Unlock:        *unlock,
		GeneratedPass: generated,
	})
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	out := map[string]any{
		"ok":                   true,
		"user_id":              res.UserID,
		"username":             res.Username,
		"must_change_password": res.MustChangePassword,
		"revoked_sessions":     res.RevokedSessions,
		"notified_channel":     res.Channel,
	}
	if generated {
		out["temporary_password"] = newPass
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
}

type adminResetPasswordParams struct {
	Username      string
	Owner         bool
	NewPassword   string
	ForceChange   bool
	Unlock        bool
	GeneratedPass bool
}

type adminResetPasswordResult struct {
	UserID             string
	OrgID              string
	Username           string
	MustChangePassword bool
	RevokedSessions    int64
	Channel            string
}

func adminResetPasswordPG(ctx context.Context, pool *pgxpool.Pool, channel string, in adminResetPasswordParams) (adminResetPasswordResult, error) {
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
			return adminResetPasswordResult{}, fmt.Errorf("target user not found")
		}
		return adminResetPasswordResult{}, fmt.Errorf("lookup user: %w", err)
	}

	hash, err := platformcrypto.HashPassword(opCtx, in.NewPassword)
	if err != nil {
		return adminResetPasswordResult{}, fmt.Errorf("hash password: %w", err)
	}

	now := time.Now().UTC()
	tx, err := pool.Begin(opCtx)
	if err != nil {
		return adminResetPasswordResult{}, fmt.Errorf("begin tx: %w", err)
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
		return adminResetPasswordResult{}, fmt.Errorf("update user password: %w", err)
	}

	sessTag, err := tx.Exec(opCtx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, userID, now)
	if err != nil {
		return adminResetPasswordResult{}, fmt.Errorf("revoke sessions: %w", err)
	}

	// Best-effort wipe of personal compute_nodes tokens when mod-dev-studio schema is present.
	var cnTable *string
	if err := tx.QueryRow(opCtx, `SELECT to_regclass('compute_nodes')::text`).Scan(&cnTable); err == nil && cnTable != nil && *cnTable != "" {
		_, _ = tx.Exec(opCtx, `
			UPDATE compute_nodes
			SET node_token_hash = NULL,
				status = 'offline',
				active_slots = 0,
				updated_at = $2
			WHERE owner_user_id = $1::uuid
		`, userID, now)
	}

	if err := tx.Commit(opCtx); err != nil {
		return adminResetPasswordResult{}, fmt.Errorf("commit tx: %w", err)
	}

	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = platformha.DefaultChannel
	}
	_ = notifyAuthRevokedPG(opCtx, pool, ch, orgID, userID, "password_reset_cli")

	return adminResetPasswordResult{
		UserID:             userID,
		OrgID:              orgID,
		Username:           username,
		MustChangePassword: in.ForceChange,
		RevokedSessions:    sessTag.RowsAffected(),
		Channel:            ch,
	}, nil
}

func runAdminSessionRevokeAll(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("admin session revoke-all", flag.ContinueOnError)
	fs.SetOutput(stderr)
	username := fs.String("username", "", "Revoke all sessions for a specific username")
	all := fs.Bool("all", false, "Revoke all active sessions for all users")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	targetUsername := strings.ToLower(strings.TrimSpace(*username))
	if !*all && targetUsername == "" {
		fmt.Fprintln(stderr, "error: either --username <user> or --all is required")
		return 2
	}
	if *all && targetUsername != "" {
		fmt.Fprintln(stderr, "error: specify only one of --username or --all")
		return 2
	}

	pool, cfg, err := openAdminPG(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	revoked, notified, ch, err := adminRevokeAllSessionsPG(ctx, pool, cfg.ClusterChannel, targetUsername, *all)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	b, _ := json.MarshalIndent(map[string]any{
		"ok":               true,
		"revoked_sessions": revoked,
		"notified_users":   notified,
		"notified_channel": ch,
	}, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
}

func adminRevokeAllSessionsPG(ctx context.Context, pool *pgxpool.Pool, channel, username string, all bool) (int64, int, string, error) {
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
	for _, u := range targets {
		_ = notifyAuthRevokedPG(opCtx, pool, ch, u.orgID, u.id, "admin_session_revoke")
	}
	return totalRevoked, len(targets), ch, nil
}

func runAdminEnablePasswordLogin(ctx context.Context, stdout, stderr io.Writer) int {
	pool, _, err := openAdminPG(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if _, err := pool.Exec(opCtx, `
		UPDATE organizations
		SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{allow_password_login}', 'true'::jsonb, true),
			updated_at = now()
	`); err != nil {
		fmt.Fprintf(stderr, "error: enable password login: %v\n", err)
		return 1
	}
	_, _ = fmt.Fprintln(stdout, `{"ok":true,"password_login_enabled":true}`)
	return 0
}

func notifyAuthRevokedPG(ctx context.Context, pool *pgxpool.Pool, channel, orgID, userID, reason string) error {
	raw, err := platformha.ValidateAndEncode(platformha.ControlSignal{
		Type:   platformha.EventAuthRevoked,
		Origin: "fdbased-admin-cli",
		OrgID:  orgID,
		UserID: userID,
		Reason: reason,
	})
	if err != nil {
		return err
	}
	_, err = pool.Exec(ctx, `SELECT pg_notify($1, $2)`, channel, string(raw))
	return err
}
