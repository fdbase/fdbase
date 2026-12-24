package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestAdminCLI_ResetPasswordAndRevokeAll_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 admin CLI test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatal(err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_admintest_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		_, _ = adminPool.Exec(context.Background(), fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, _ := url.Parse(baseDSN)
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}

	authSvc := auth.NewService(pool, nil)
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:  "BreakGlass Org",
		Mode:     auth.ModeOPC,
		Username: "rootowner",
		Password: "InitialPassword123!",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	// Listen on HA control bus to prove pg_notify fires live without restart!
	ch := "fdbase_admin_test_" + hex.EncodeToString(rnd[:])
	haBus, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool: pool,
		NodeID:     "node-live-1",
		Channel:    ch,
	})
	if err != nil {
		t.Fatal(err)
	}
	notifiedCh := make(chan platformha.ControlSignal, 4)
	haBus.Subscribe(platformha.EventAuthRevoked, func(_ context.Context, sig platformha.ControlSignal) {
		notifiedCh <- sig
	})
	if err := haBus.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = haBus.Close() }()
	if err := haBus.WaitReady(ctx); err != nil {
		t.Fatal(err)
	}

	// 1. auth.AdminResetPasswordPG (--owner --generate, force change = true)
	res, err := auth.AdminResetPasswordPG(ctx, pool, ch, auth.AdminCLIResetPasswordParams{
		Owner:       true,
		NewPassword: "RecoveredPassword999!",
		ForceChange: true,
	})
	if err != nil {
		t.Fatalf("AdminResetPasswordPG: %v", err)
	}
	if res.UserID != boot.User.ID || res.RevokedSessions != 1 || !res.MustChangePassword {
		t.Fatalf("unexpected reset result: %+v", res)
	}

	// Old session MUST be revoked.
	if _, err := authSvc.AuthenticateSession(ctx, boot.SessionToken); err == nil {
		t.Fatalf("expected old session to be revoked after admin reset-password")
	}

	// Live HA notification MUST arrive.
	select {
	case sig := <-notifiedCh:
		if sig.UserID != boot.User.ID || sig.Reason != "password_reset_cli" {
			t.Fatalf("unexpected HA signal: %+v", sig)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for pg_notify auth_revoked signal")
	}

	// Login with new password succeeds and has must_change_password=true.
	loginRes, err := authSvc.Login(ctx, "rootowner", "RecoveredPassword999!", "127.0.0.1")
	if err != nil || !loginRes.User.MustChangePassword {
		t.Fatalf("expected login with recovered password & must_change_password=true, got res=%+v err=%v", loginRes, err)
	}

	// 2. auth.AdminRevokeAllSessionsPG (--all) revokes active session and sends pg_notify.
	revoked, notified, _, err := auth.AdminRevokeAllSessionsPG(ctx, pool, ch, "", true)
	if err != nil || revoked != 1 || notified < 1 {
		t.Fatalf("unexpected revoke-all result: revoked=%d notified=%d err=%v", revoked, notified, err)
	}
	if _, err := authSvc.AuthenticateSession(ctx, loginRes.SessionToken); err == nil {
		t.Fatalf("expected session revoked after admin session revoke-all")
	}

	// 3. Smoke test CLI flag parsing via runAdminCLI help & validation.
	var out, errBuf bytes.Buffer
	if code := runAdminCLI(ctx, []string{"help"}, nil, &out, &errBuf); code != 0 || !strings.Contains(out.String(), "reset-password") {
		t.Fatalf("unexpected admin help output: code=%d out=%s", code, out.String())
	}
	// Verify JSON output path on --password-stdin end-to-end via env var.
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", u.String())
	t.Setenv("FDBASE_CLUSTER_CHANNEL", ch)
	out.Reset()
	errBuf.Reset()
	code := runAdminCLI(ctx, []string{"reset-password", "--owner", "--password-stdin", "--no-force-change"}, strings.NewReader("StdinPassword123!\n"), &out, &errBuf)
	if code != 0 {
		t.Fatalf("runAdminCLI reset-password exit=%d stderr=%s", code, errBuf.String())
	}
	var cliResp map[string]any
	if err := json.Unmarshal(out.Bytes(), &cliResp); err != nil || cliResp["ok"] != true || cliResp["must_change_password"] != false {
		t.Fatalf("unexpected CLI JSON response: %s (err=%v)", out.String(), err)
	}
}
