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

	"github.com/fdbase/fdbase/server/internal/bootstrap"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/storage"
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
	case "reconcile-app-schemas":
		return runAdminReconcileAppSchemasWithConfig(ctx, config.Load(), stdout, stderr)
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
  fdbased admin reconcile-app-schemas

Notes:
  - Connects directly to FDBASE_DATABASE_DIRECT_URL (or FDBASE_DATABASE_URL).
  - Broadcasts PG NOTIFY (auth_revoked) on FDBASE_CLUSTER_CHANNEL for instant live kickout without restarting fdbased.
  - Plaintext --password flags are intentionally disallowed to avoid process-list / shell-history leaks.`)
}

func runAdminSchemaStatus(ctx context.Context, stdout, stderr io.Writer) int {
	cfg := config.Load()
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), false)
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
	cfg := config.Load()
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), false)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	opCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	report, err := storage.MigrateCheck(opCtx, pool, storage.MigrateCheckOptions{
		CurrentVersion:        config.Version,
		KnownModuleMigrations: bootstrap.KnownBuiltinModuleMigrations(),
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
	if (!*owner && targetUsername == "") || (*owner && targetUsername != "") {
		fmt.Fprintln(stderr, "error: specify exactly one of --username <user> or --owner")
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
		newPass, generated = p, true
	case *passwordStdin:
		line, err := bufio.NewReader(stdin).ReadString('\n')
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

	cfg := config.Load()
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), true)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	res, err := auth.AdminResetPasswordPG(ctx, pool, cfg.ClusterChannel, auth.AdminCLIResetPasswordParams{
		Username:      targetUsername,
		Owner:         *owner,
		NewPassword:   newPass,
		ForceChange:   !*noForceChange,
		Unlock:        *unlock,
		GeneratedPass: generated,
		ClusterSecret: resolveAdminClusterSecret(cfg),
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
		"revoked_tokens":       res.RevokedTokens,
		"notified_channel":     res.Channel,
	}
	if generated {
		out["temporary_password"] = newPass
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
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
	if (!*all && targetUsername == "") || (*all && targetUsername != "") {
		fmt.Fprintln(stderr, "error: specify exactly one of --username <user> or --all")
		return 2
	}

	cfg := config.Load()
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), true)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	revoked, notified, ch, err := auth.AdminRevokeAllSessionsPG(ctx, pool, cfg.ClusterChannel, targetUsername, *all, resolveAdminClusterSecret(cfg))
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

func runAdminEnablePasswordLogin(ctx context.Context, stdout, stderr io.Writer) int {
	cfg := config.Load()
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), true)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	if err := auth.AdminEnablePasswordLoginPG(ctx, pool); err != nil {
		fmt.Fprintf(stderr, "error: enable password login: %v\n", err)
		return 1
	}
	_, _ = fmt.Fprintln(stdout, `{"ok":true,"password_login_enabled":true}`)
	return 0
}

func resolveAdminClusterSecret(cfg config.Config) string {
	if s := strings.TrimSpace(cfg.ClusterSecret); s != "" {
		return s
	}
	v, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:     cfg.MasterKey,
		MasterKeyPrev: cfg.MasterKeyPrev,
		DataDir:       cfg.DataDir,
	})
	if err != nil {
		return ""
	}
	derived, err := v.DeriveKey("fdbase-cluster-ha-hmac", 32)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", derived)
}

func runAdminReconcileAppSchemasWithConfig(ctx context.Context, cfg config.Config, stdout, stderr io.Writer) int {
	pool, err := storage.OpenDirectPool(ctx, cfg.EffectiveDirectDatabaseURL(), true)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer pool.Close()

	opCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	rep, err := coreops.ReconcileAppSchemasPG(opCtx, pool)
	if err != nil {
		fmt.Fprintf(stderr, "error: reconcile-app-schemas: %v\n", err)
		return 1
	}
	b, _ := json.MarshalIndent(rep, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
}
