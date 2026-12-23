package auth

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

type recordingEventBus struct {
	mu     sync.Mutex
	events []drivers.Event
	subs   map[string][]drivers.EventHandler
}

func newRecordingEventBus() *recordingEventBus {
	return &recordingEventBus{
		subs: make(map[string][]drivers.EventHandler),
	}
}

func (b *recordingEventBus) Name() string { return "test-recording-bus" }

func (b *recordingEventBus) Publish(ctx context.Context, evt drivers.Event) error {
	b.mu.Lock()
	b.events = append(b.events, evt)
	handlers := append([]drivers.EventHandler(nil), b.subs[evt.Type]...)
	b.mu.Unlock()
	for _, h := range handlers {
		h(ctx, evt)
	}
	return nil
}

type noopSubscription struct {
	unsubscribed bool
	mu           sync.Mutex
}

func (s *noopSubscription) Unsubscribe() {
	s.mu.Lock()
	s.unsubscribed = true
	s.mu.Unlock()
}

func (b *recordingEventBus) Subscribe(pattern string, handler drivers.EventHandler) (drivers.Subscription, error) {
	b.mu.Lock()
	b.subs[pattern] = append(b.subs[pattern], handler)
	b.mu.Unlock()
	return &noopSubscription{}, nil
}

func (b *recordingEventBus) Close() error { return nil }

func (b *recordingEventBus) Events() []drivers.Event {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]drivers.Event, len(b.events))
	copy(out, b.events)
	return out
}

func TestGenerateTemporaryPassword(t *testing.T) {
	p1, err := GenerateTemporaryPassword()
	if err != nil {
		t.Fatalf("GenerateTemporaryPassword #1: %v", err)
	}
	p2, err := GenerateTemporaryPassword()
	if err != nil {
		t.Fatalf("GenerateTemporaryPassword #2: %v", err)
	}
	if len(p1) != generatedTempPassLength {
		t.Fatalf("len(p1) = %d, want %d", len(p1), generatedTempPassLength)
	}
	if p1 == p2 {
		t.Fatalf("expected two CSPRNG temporary passwords to differ, both were %q", p1)
	}
	for i := 0; i < len(p1); i++ {
		if !strings.ContainsRune(tempPasswordAlphabet, rune(p1[i])) {
			t.Fatalf("character %q at index %d not in tempPasswordAlphabet", p1[i], i)
		}
	}
}

func TestSummarizeUserAgent(t *testing.T) {
	cases := []struct {
		ua        string
		wantKind  string
		wantLabel string
	}{
		{"", "browser", "Unknown client"},
		{"   ", "browser", "Unknown client"},
		{"FDBaseDesktop/1.4 (Macintosh; Mac OS X)", "desktop", "FDBase Desktop · macOS"},
		{"Electron/29.0 (Windows NT 10.0)", "desktop", "FDBase Desktop · Windows"},
		{"FDBaseDesktop/1.0 (Linux x86_64)", "desktop", "FDBase Desktop · Linux"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)", "mobile", "Mobile · iOS"},
		{"Mozilla/5.0 (iPad; CPU OS 17_0)", "mobile", "Mobile · iOS"},
		{"Mozilla/5.0 (Linux; Android 14; Pixel 8)", "mobile", "Mobile · Android"},
		{"Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Edg/120.0", "browser", "Edge · Windows"},
		{"Mozilla/5.0 (X11; Linux x86_64; rv:124.0) Gecko/20100101 Firefox/124.0", "browser", "Firefox · Linux"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/124.0 Safari/537.36", "browser", "Chrome · macOS"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15", "browser", "Safari · macOS"},
		{"curl/8.7.1 Darwin/23.0", "browser", "Browser · macOS"},
		{"CustomBot/1.0", "browser", "Browser · Unknown OS"},
	}

	for _, tc := range cases {
		kind, label := summarizeUserAgent(tc.ua)
		if kind != tc.wantKind || label != tc.wantLabel {
			t.Errorf("summarizeUserAgent(%q) = (%q, %q), want (%q, %q)", tc.ua, kind, label, tc.wantKind, tc.wantLabel)
		}
	}
}

func TestLifecycle_ChangePassword(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()
	bus := newRecordingEventBus()

	now := time.Date(2026, 4, 2, 10, 0, 0, 0, time.UTC)
	limiter := NewLoginRateLimiter(RateLimitConfig{
		IPMaxAttempts:      50,
		AccountMaxFailures: 2,
		AccountBaseBackoff: time.Minute,
		Now:                func() time.Time { return now },
	})
	svc := NewService(pool, bus,
		WithClock(func() time.Time { return now }),
		WithLoginRateLimiter(limiter),
		WithAuthCacheTTL(30*time.Second),
	)
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Lifecycle Org",
		Mode:     ModeEnterprise,
		Username: "owner_lc",
		Password: "InitialPassword!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	// Validation error branches.
	if _, err := svc.ChangePassword(ctx, "not-a-uuid", "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "InitialPassword!1",
		NewPassword:     "NewPassword!2",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid user_id err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ChangePassword(ctx, boot.User.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "InitialPassword!1",
		NewPassword:     "short",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("short password err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ChangePassword(ctx, boot.User.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "InitialPassword!1",
		NewPassword:     strings.Repeat("a", MaxPasswordLength+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too long password err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ChangePassword(ctx, boot.User.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "",
		NewPassword:     "NewPassword!2",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty current password err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ChangePassword(ctx, boot.User.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "InitialPassword!1",
		NewPassword:     "InitialPassword!1",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("identical password err = %v, want ErrInvalidInput", err)
	}

	// Non-existent user -> ErrNotFound.
	if _, err := svc.ChangePassword(ctx, uuid.NewString(), "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "InitialPassword!1",
		NewPassword:     "NewPassword!2",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown user err = %v, want ErrNotFound", err)
	}

	// Create a member for disabled & SSO-only & normal change password tests.
	member, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "member_pw",
		Password: "MemberPassword!1",
		Role:     RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser(member_pw): %v", err)
	}

	// Wrong current password twice triggers rate limit backoff on 3rd attempt.
	for i := 0; i < 2; i++ {
		if _, err := svc.ChangePassword(ctx, member.ID, "", "198.51.100.5", "UA", ChangePasswordInput{
			CurrentPassword: "WrongPassword!99",
			NewPassword:     "MemberPassword!2",
		}); !errors.Is(err, ErrInvalidCredentials) {
			t.Fatalf("wrong password #%d err = %v, want ErrInvalidCredentials", i+1, err)
		}
	}
	_, rlErr := svc.ChangePassword(ctx, member.ID, "", "198.51.100.5", "UA", ChangePasswordInput{
		CurrentPassword: "MemberPassword!1",
		NewPassword:     "MemberPassword!2",
	})
	var rle *RateLimitError
	if !errors.As(rlErr, &rle) || !errors.Is(rlErr, ErrRateLimited) {
		t.Fatalf("expected RateLimitError on 3rd attempt, got %v", rlErr)
	}
	if rle.RetryAfter <= 0 || !strings.Contains(rle.Error(), "too many password change attempts") {
		t.Fatalf("unexpected RateLimitError fields: %+v msg=%q", rle, rle.Error())
	}
	limiter.Reset()

	// Set must_change_password=true and create two sessions + one API token for member.
	if _, err := pool.Exec(ctx, `UPDATE users SET must_change_password = true WHERE id = $1`, member.ID); err != nil {
		t.Fatalf("set must_change_password: %v", err)
	}
	sess1, err := svc.LoginWithUserAgent(ctx, "member_pw", "MemberPassword!1", "198.51.100.6", "Chrome/124.0 (Macintosh)")
	if err != nil {
		t.Fatalf("Login sess1: %v", err)
	}
	sess2, err := svc.LoginWithUserAgent(ctx, "member_pw", "MemberPassword!1", "198.51.100.7", "Firefox/124.0 (Linux)")
	if err != nil {
		t.Fatalf("Login sess2: %v", err)
	}
	// Populate L1 session cache to verify ChangePassword invalidates it.
	if _, err := svc.AuthenticateSession(ctx, sess1.SessionToken); err != nil {
		t.Fatalf("prime cache sess1: %v", err)
	}
	if _, err := svc.AuthenticateSession(ctx, sess2.SessionToken); err != nil {
		t.Fatalf("prime cache sess2: %v", err)
	}

	// Change password rotating sess1 and revoking sibling sess2 (default RevokeOtherSessions=true).
	res1, err := svc.ChangePassword(ctx, member.ID, sess1.SessionID, "198.51.100.6", "Chrome/124.0", ChangePasswordInput{
		CurrentPassword: "MemberPassword!1",
		NewPassword:     "MemberPassword!2",
	})
	if err != nil {
		t.Fatalf("ChangePassword #1: %v", err)
	}
	if res1.SessionID != sess1.SessionID || res1.SessionToken == "" || res1.SessionToken == sess1.SessionToken {
		t.Fatalf("expected rotated token on existing session ID, got %+v", res1)
	}
	if res1.RevokedSessions != 1 || res1.RevokedTokens != 0 || res1.RevokeNodesNeeded {
		t.Fatalf("unexpected counts on ChangePassword #1: %+v", res1)
	}
	if res1.AuthVersion <= member.AuthVersion {
		t.Fatalf("auth_version = %d, want > %d", res1.AuthVersion, member.AuthVersion)
	}

	// Old sess1 token and sibling sess2 token must fail; rotated token succeeds with must_change_password=false.
	if _, err := svc.AuthenticateSession(ctx, sess1.SessionToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("old sess1 token should be invalid, got %v", err)
	}
	if _, err := svc.AuthenticateSession(ctx, sess2.SessionToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("sibling sess2 token should be revoked, got %v", err)
	}
	pRotated, err := svc.AuthenticateSession(ctx, res1.SessionToken)
	if err != nil {
		t.Fatalf("AuthenticateSession(rotated): %v", err)
	}
	if pRotated.User.MustChangePassword {
		t.Fatalf("expected must_change_password to be cleared after ChangePassword")
	}

	// Second ChangePassword with empty currentSessionID (inserts new session), RevokeOtherSessions=false,
	// and RevokeTokensAndNodes=true -> revokes PAT and publishes auth.revoked event.
	pat, err := svc.CreateAPIToken(ctx, member, "CI Token", []string{"read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	keepOther := false
	emergency := true
	res2, err := svc.ChangePassword(ctx, member.ID, "", "198.51.100.8", "Safari/605.1.15 (Macintosh)", ChangePasswordInput{
		CurrentPassword:      "MemberPassword!2",
		NewPassword:          "MemberPassword!3",
		RevokeOtherSessions:  &keepOther,
		RevokeTokensAndNodes: &emergency,
	})
	if err != nil {
		t.Fatalf("ChangePassword #2: %v", err)
	}
	if res2.SessionID == res1.SessionID || res2.RevokedSessions != 0 || res2.RevokedTokens != 1 || !res2.RevokeNodesNeeded {
		t.Fatalf("unexpected ChangePassword #2 result: %+v", res2)
	}
	// Previous rotated session still valid because RevokeOtherSessions=false.
	if _, err := svc.AuthenticateSession(ctx, res1.SessionToken); err != nil {
		t.Fatalf("previous session should remain valid when RevokeOtherSessions=false: %v", err)
	}
	// API token revoked.
	if _, err := svc.AuthenticateAPIToken(ctx, pat.RawToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("API token should be revoked, got %v", err)
	}
	// Verify auth.revoked CloudEvent was published.
	foundEmergencyEvt := false
	for _, ev := range bus.Events() {
		if ev.Type == EventTypeAuthRevoked {
			var p AuthRevokedPayload
			if json.Unmarshal(ev.Data, &p) == nil && p.UserID == member.ID && p.Reason == "password_changed_emergency" {
				foundEmergencyEvt = true
			}
		}
	}
	if !foundEmergencyEvt {
		t.Fatalf("expected auth.revoked event with reason=password_changed_emergency")
	}

	// Corrupt PHC hash returns ErrInvalidCredentials.
	if _, err := pool.Exec(ctx, `UPDATE users SET password_hash = 'corrupt-phc' WHERE id = $1`, member.ID); err != nil {
		t.Fatalf("set corrupt phc: %v", err)
	}
	if _, err := svc.ChangePassword(ctx, member.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "MemberPassword!3",
		NewPassword:     "MemberPassword!4",
	}); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("corrupt phc err = %v, want ErrInvalidCredentials", err)
	}

	// SSO-only user (NULL password_hash) returns ErrPasswordNotConfigured.
	if _, err := pool.Exec(ctx, `UPDATE users SET password_hash = NULL WHERE id = $1`, member.ID); err != nil {
		t.Fatalf("clear password_hash: %v", err)
	}
	if _, err := svc.ChangePassword(ctx, member.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "MemberPassword!3",
		NewPassword:     "MemberPassword!4",
	}); !errors.Is(err, ErrPasswordNotConfigured) {
		t.Fatalf("sso-only user err = %v, want ErrPasswordNotConfigured", err)
	}

	// Disabled user returns ErrUserDisabled.
	if err := svc.DisableUser(ctx, boot.User, member.ID); err != nil {
		t.Fatalf("DisableUser: %v", err)
	}
	if _, err := svc.ChangePassword(ctx, member.ID, "", "127.0.0.1", "UA", ChangePasswordInput{
		CurrentPassword: "MemberPassword!3",
		NewPassword:     "MemberPassword!4",
	}); !errors.Is(err, ErrUserDisabled) {
		t.Fatalf("disabled user err = %v, want ErrUserDisabled", err)
	}
}

func TestLifecycle_AdminResetPassword_EnableUser_And_UpdateProfile(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()
	bus := newRecordingEventBus()

	now := time.Date(2026, 4, 2, 11, 0, 0, 0, time.UTC)
	svc := NewService(pool, bus,
		WithClock(func() time.Time { return now }),
		WithRateLimitDisabled(),
	)
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Admin Lifecycle Org",
		Mode:     ModeEnterprise,
		Username: "owner_adm",
		Password: "OwnerPassword!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	adminUser, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "admin_u",
		Password: "AdminPassword!1",
		Role:     RoleAdmin,
	})
	if err != nil {
		t.Fatalf("CreateUser(admin): %v", err)
	}
	memberUser, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "member_u",
		Password: "MemberPassword!1",
		Role:     RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser(member): %v", err)
	}

	// Insert a second org + user to test cross-org isolation.
	var otherOrgID, otherUserID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode) VALUES ('other-org', 'Other Org', 'enterprise') RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("insert other org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, display_name, role, status)
		VALUES ($1, 'outsider', 'Outsider', 'member', 'disabled')
		RETURNING id::text
	`, otherOrgID).Scan(&otherUserID); err != nil {
		t.Fatalf("insert outsider user: %v", err)
	}

	t.Run("admin_reset_password_guards_and_success", func(t *testing.T) {
		disabledActor := boot.User
		disabledActor.Status = StatusDisabled
		if _, err := svc.AdminResetPassword(ctx, disabledActor, memberUser.ID, AdminResetPasswordInput{}); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("disabled actor err = %v, want ErrUserDisabled", err)
		}
		if _, err := svc.AdminResetPassword(ctx, memberUser, adminUser.ID, AdminResetPasswordInput{}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("member actor err = %v, want ErrForbidden", err)
		}
		if _, err := svc.AdminResetPassword(ctx, boot.User, "bad-uuid", AdminResetPasswordInput{}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("invalid target id err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.AdminResetPassword(ctx, boot.User, boot.User.ID, AdminResetPasswordInput{}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("self reset err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.AdminResetPassword(ctx, boot.User, memberUser.ID, AdminResetPasswordInput{NewPassword: "tiny"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("short reset password err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.AdminResetPassword(ctx, boot.User, uuid.NewString(), AdminResetPasswordInput{}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unknown target err = %v, want ErrNotFound", err)
		}
		if _, err := svc.AdminResetPassword(ctx, boot.User, otherUserID, AdminResetPasswordInput{}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("cross-org reset err = %v, want ErrForbidden", err)
		}
		if _, err := svc.AdminResetPassword(ctx, adminUser, boot.User.ID, AdminResetPasswordInput{}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("admin resetting owner err = %v, want ErrForbidden", err)
		}

		// Create active session for memberUser before reset.
		ms, err := svc.Login(ctx, "member_u", "MemberPassword!1", "127.0.0.1")
		if err != nil {
			t.Fatalf("Login member_u: %v", err)
		}

		// Auto-generated temporary password + require_change defaults to true.
		resetRes, err := svc.AdminResetPassword(ctx, adminUser, memberUser.ID, AdminResetPasswordInput{})
		if err != nil {
			t.Fatalf("AdminResetPassword(auto): %v", err)
		}
		if len(resetRes.TemporaryPassword) != generatedTempPassLength || !resetRes.MustChangePassword || resetRes.RevokedSessions != 1 {
			t.Fatalf("unexpected auto reset result: %+v", resetRes)
		}
		if _, err := svc.AuthenticateSession(ctx, ms.SessionToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("member session should be revoked after admin reset, got %v", err)
		}
		// Member can log in with the generated temporary password.
		if _, err := svc.Login(ctx, "member_u", resetRes.TemporaryPassword, "127.0.0.1"); err != nil {
			t.Fatalf("Login with temporary password failed: %v", err)
		}

		// Explicit new password with RequireChange=false.
		reqChange := false
		resetRes2, err := svc.AdminResetPassword(ctx, boot.User, memberUser.ID, AdminResetPasswordInput{
			NewPassword:   "ExplicitReset!99",
			RequireChange: &reqChange,
		})
		if err != nil {
			t.Fatalf("AdminResetPassword(explicit): %v", err)
		}
		if resetRes2.TemporaryPassword != "" || resetRes2.MustChangePassword {
			t.Fatalf("expected no temp password and must_change_password=false, got %+v", resetRes2)
		}
	})

	t.Run("enable_user_guards_and_success", func(t *testing.T) {
		disabledActor := boot.User
		disabledActor.Status = StatusDisabled
		if _, err := svc.EnableUser(ctx, disabledActor, memberUser.ID); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("EnableUser(disabled actor) err = %v, want ErrUserDisabled", err)
		}
		if _, err := svc.EnableUser(ctx, memberUser, adminUser.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("EnableUser(member actor) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.EnableUser(ctx, boot.User, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("EnableUser(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.EnableUser(ctx, boot.User, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("EnableUser(not found) err = %v, want ErrNotFound", err)
		}
		if _, err := svc.EnableUser(ctx, boot.User, otherUserID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("EnableUser(cross org) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.EnableUser(ctx, adminUser, boot.User.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("EnableUser(admin -> owner) err = %v, want ErrForbidden", err)
		}

		if err := svc.DisableUser(ctx, boot.User, memberUser.ID); err != nil {
			t.Fatalf("DisableUser: %v", err)
		}
		if _, err := svc.Login(ctx, "member_u", "ExplicitReset!99", "127.0.0.1"); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("disabled member login err = %v, want ErrUserDisabled", err)
		}
		reEnabled, err := svc.EnableUser(ctx, adminUser, memberUser.ID)
		if err != nil {
			t.Fatalf("EnableUser(member): %v", err)
		}
		if reEnabled.Status != StatusActive {
			t.Fatalf("status = %q, want active", reEnabled.Status)
		}
		if _, err := svc.Login(ctx, "member_u", "ExplicitReset!99", "127.0.0.1"); err != nil {
			t.Fatalf("re-enabled member login failed: %v", err)
		}
	})

	t.Run("update_user_profile", func(t *testing.T) {
		empty := "   "
		tooLong := strings.Repeat("x", 121)
		badTZ := "Mars/Olympus"

		if _, err := svc.UpdateUserProfile(ctx, "bad-uuid", UpdateProfileInput{}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("bad uuid err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{DisplayName: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty display_name err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{DisplayName: &tooLong}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("long display_name err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{Locale: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty locale err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{Timezone: &empty}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty timezone err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{Timezone: &badTZ}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("bad timezone err = %v, want ErrInvalidInput", err)
		}
		newName := "Alice Updated"
		newLocale := "zh-CN"
		newTZ := "Asia/Shanghai"
		if _, err := svc.UpdateUserProfile(ctx, uuid.NewString(), UpdateProfileInput{DisplayName: &newName}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unknown user err = %v, want ErrNotFound", err)
		}

		updated, err := svc.UpdateUserProfile(ctx, memberUser.ID, UpdateProfileInput{
			DisplayName: &newName,
			Locale:      &newLocale,
			Timezone:    &newTZ,
		})
		if err != nil {
			t.Fatalf("UpdateUserProfile: %v", err)
		}
		if updated.DisplayName != "Alice Updated" || updated.Locale != "zh-CN" || updated.Timezone != "Asia/Shanghai" {
			t.Fatalf("unexpected updated profile: %+v", updated)
		}
	})
}

func TestLifecycle_Sessions_PairCodes_And_PasswordPolicy(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()

	now := time.Date(2026, 4, 2, 12, 0, 0, 0, time.UTC)
	svc := NewService(pool, nil,
		WithClock(func() time.Time { return now }),
		WithRateLimitDisabled(),
	)
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Sessions Org",
		Mode:     ModeEnterprise,
		Username: "owner_s",
		Password: "OwnerPassword!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	adminUser, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "admin_s",
		Password: "AdminPassword!1",
		Role:     RoleAdmin,
	})
	if err != nil {
		t.Fatalf("CreateUser(admin_s): %v", err)
	}
	memberUser, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "member_s",
		Password: "MemberPassword!1",
		Role:     RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser(member_s): %v", err)
	}

	// Second org + user for cross-org checks.
	var otherOrgID, otherUserID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode) VALUES ('sess-other', 'Other', 'enterprise') RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("insert other org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, display_name, role, status)
		VALUES ($1, 'other_s', 'Other', 'member', 'active')
		RETURNING id::text
	`, otherOrgID).Scan(&otherUserID); err != nil {
		t.Fatalf("insert other user: %v", err)
	}
	otherSess, err := svc.CreateSessionForUser(ctx, otherUserID, "10.0.0.9", "FDBaseDesktop/1.0 (Linux)")
	if err != nil {
		t.Fatalf("CreateSessionForUser(other): %v", err)
	}

	t.Run("create_list_revoke_sessions", func(t *testing.T) {
		if _, err := svc.CreateSessionForUser(ctx, "bad-uuid", "127.0.0.1", "UA"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("CreateSessionForUser(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.CreateSessionForUser(ctx, uuid.NewString(), "127.0.0.1", "UA"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("CreateSessionForUser(not found) err = %v, want ErrNotFound", err)
		}

		s1, err := svc.CreateSessionForUser(ctx, memberUser.ID, "198.51.100.11", "Mozilla/5.0 (Macintosh) Chrome/124.0")
		if err != nil {
			t.Fatalf("CreateSessionForUser s1: %v", err)
		}
		now = now.Add(time.Minute)
		s2, err := svc.CreateSessionForUser(ctx, memberUser.ID, "198.51.100.12", "FDBaseDesktop/1.2 (Windows)")
		if err != nil {
			t.Fatalf("CreateSessionForUser s2: %v", err)
		}
		now = now.Add(time.Minute)
		s3, err := svc.CreateSessionForUser(ctx, memberUser.ID, "198.51.100.13", "Mozilla/5.0 (iPhone)")
		if err != nil {
			t.Fatalf("CreateSessionForUser s3: %v", err)
		}

		// ListSessions
		if _, err := svc.ListSessions(ctx, "bad-uuid", ""); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("ListSessions(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		list, err := svc.ListSessions(ctx, memberUser.ID, s2.SessionID)
		if err != nil {
			t.Fatalf("ListSessions: %v", err)
		}
		if len(list) != 3 {
			t.Fatalf("len(ListSessions) = %d, want 3", len(list))
		}
		// Ordered by last_seen_at DESC: s3, s2, s1.
		if list[0].ID != s3.SessionID || list[0].ClientKind != "mobile" {
			t.Fatalf("list[0] = %+v, want s3 mobile", list[0])
		}
		if list[1].ID != s2.SessionID || !list[1].Current || list[1].ClientKind != "desktop" {
			t.Fatalf("list[1] = %+v, want s2 current desktop", list[1])
		}

		// ListOrgSessions
		if _, err := svc.ListOrgSessions(ctx, "bad-org", "", "", 10); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("ListOrgSessions(bad org) err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.ListOrgSessions(ctx, boot.Org.ID, "bad-user", "", 10); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("ListOrgSessions(bad user) err = %v, want ErrInvalidInput", err)
		}
		allOrgSess, err := svc.ListOrgSessions(ctx, boot.Org.ID, "", boot.SessionID, 0)
		if err != nil {
			t.Fatalf("ListOrgSessions(all): %v", err)
		}
		if len(allOrgSess) != 4 { // boot owner session + 3 member sessions
			t.Fatalf("len(allOrgSess) = %d, want 4", len(allOrgSess))
		}
		filteredOrgSess, err := svc.ListOrgSessions(ctx, boot.Org.ID, memberUser.ID, s1.SessionID, 500)
		if err != nil {
			t.Fatalf("ListOrgSessions(filtered): %v", err)
		}
		if len(filteredOrgSess) != 3 {
			t.Fatalf("len(filteredOrgSess) = %d, want 3", len(filteredOrgSess))
		}

		// RevokeSession guards
		if _, err := svc.RevokeSession(ctx, memberUser, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("RevokeSession(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.RevokeSession(ctx, memberUser, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("RevokeSession(not found) err = %v, want ErrNotFound", err)
		}
		if _, err := svc.RevokeSession(ctx, boot.User, otherSess.SessionID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RevokeSession(cross org) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.RevokeSession(ctx, memberUser, boot.SessionID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RevokeSession(member -> owner) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.RevokeSession(ctx, adminUser, boot.SessionID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("RevokeSession(admin -> owner) err = %v, want ErrForbidden", err)
		}
		// Prime cache for s1 then revoke it as admin.
		if _, err := svc.AuthenticateSession(ctx, s1.SessionToken); err != nil {
			t.Fatalf("prime cache s1: %v", err)
		}
		ownerID, err := svc.RevokeSession(ctx, adminUser, s1.SessionID)
		if err != nil || ownerID != memberUser.ID {
			t.Fatalf("RevokeSession(admin -> member) ownerID=%q err=%v", ownerID, err)
		}
		if _, err := svc.AuthenticateSession(ctx, s1.SessionToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("s1 should be revoked immediately even from cache, got %v", err)
		}

		// RevokeOtherSessions
		if _, err := svc.RevokeOtherSessions(ctx, "bad-uuid", ""); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("RevokeOtherSessions(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		revCount, err := svc.RevokeOtherSessions(ctx, memberUser.ID, s2.SessionID)
		if err != nil || revCount != 1 {
			t.Fatalf("RevokeOtherSessions(keep s2) count=%d err=%v, want 1", revCount, err)
		}
		// Empty currentSessionID revokes remaining s2 as well.
		revAllCount, err := svc.RevokeOtherSessions(ctx, memberUser.ID, "")
		if err != nil || revAllCount != 1 {
			t.Fatalf("RevokeOtherSessions(all) count=%d err=%v, want 1", revAllCount, err)
		}

		// AdminRevokeAllUserSessions
		disabledActor := boot.User
		disabledActor.Status = StatusDisabled
		if _, err := svc.AdminRevokeAllUserSessions(ctx, disabledActor, memberUser.ID); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("AdminRevokeAllUserSessions(disabled actor) err = %v, want ErrUserDisabled", err)
		}
		if _, err := svc.AdminRevokeAllUserSessions(ctx, memberUser, adminUser.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("AdminRevokeAllUserSessions(member actor) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.AdminRevokeAllUserSessions(ctx, boot.User, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("AdminRevokeAllUserSessions(bad uuid) err = %v, want ErrInvalidInput", err)
		}
		if _, err := svc.AdminRevokeAllUserSessions(ctx, boot.User, uuid.NewString()); !errors.Is(err, ErrNotFound) {
			t.Fatalf("AdminRevokeAllUserSessions(not found) err = %v, want ErrNotFound", err)
		}
		if _, err := svc.AdminRevokeAllUserSessions(ctx, boot.User, otherUserID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("AdminRevokeAllUserSessions(cross org) err = %v, want ErrForbidden", err)
		}
		if _, err := svc.AdminRevokeAllUserSessions(ctx, adminUser, boot.User.ID); !errors.Is(err, ErrForbidden) {
			t.Fatalf("AdminRevokeAllUserSessions(admin -> owner) err = %v, want ErrForbidden", err)
		}

		_, _ = svc.CreateSessionForUser(ctx, memberUser.ID, "127.0.0.1", "UA1")
		_, _ = svc.CreateSessionForUser(ctx, memberUser.ID, "127.0.0.1", "UA2")
		nRevoked, err := svc.AdminRevokeAllUserSessions(ctx, adminUser, memberUser.ID)
		if err != nil || nRevoked != 2 {
			t.Fatalf("AdminRevokeAllUserSessions(member) = (%d, %v), want (2, nil)", nRevoked, err)
		}
	})

	t.Run("pair_code_create_preview_redeem", func(t *testing.T) {
		disabledU := memberUser
		disabledU.Status = StatusDisabled
		if _, _, err := svc.CreatePairCode(ctx, disabledU, "https://box.example.com/"); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("CreatePairCode(disabled) err = %v, want ErrUserDisabled", err)
		}

		code, exp, err := svc.CreatePairCode(ctx, memberUser, "https://box.example.com///")
		if err != nil {
			t.Fatalf("CreatePairCode: %v", err)
		}
		if code == "" || !exp.Equal(now.Add(DefaultPairCodeTTL)) {
			t.Fatalf("unexpected pair code result: code=%q exp=%v", code, exp)
		}

		preview, err := svc.PreviewPairCode(ctx, code)
		if err != nil {
			t.Fatalf("PreviewPairCode: %v", err)
		}
		if preview.OrgName != "Sessions Org" || preview.Username != "member_s" || preview.Origin != "https://box.example.com" {
			t.Fatalf("unexpected PairCodePreview: %+v", preview)
		}

		// Preview of unknown code fails.
		if _, err := svc.PreviewPairCode(ctx, "invalid-pair"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PreviewPairCode(invalid) err = %v, want ErrInvalidChallenge", err)
		}
		// Preview of orphan pair code (no user_id) fails.
		orphanPair, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: ChallengeKindPairCode,
			TTL:  DefaultPairCodeTTL,
		})
		if err != nil {
			t.Fatalf("CreateChallenge(orphan pair): %v", err)
		}
		if _, err := svc.PreviewPairCode(ctx, orphanPair); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PreviewPairCode(orphan) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.RedeemPairCode(ctx, orphanPair, "127.0.0.1", "UA"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("RedeemPairCode(orphan) err = %v, want ErrInvalidChallenge", err)
		}

		// Redeem valid pair code once; replay fails.
		redeemed, err := svc.RedeemPairCode(ctx, code, "198.51.100.33", "FDBaseDesktop/1.0 (macOS)")
		if err != nil {
			t.Fatalf("RedeemPairCode: %v", err)
		}
		if redeemed.User.ID != memberUser.ID || redeemed.SessionToken == "" {
			t.Fatalf("unexpected RedeemPairCode result: %+v", redeemed)
		}
		if _, err := svc.RedeemPairCode(ctx, code, "198.51.100.33", "UA"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("RedeemPairCode(replay) err = %v, want ErrInvalidChallenge", err)
		}

		// Preview and CreateSessionForUser reject disabled user.
		code2, _, err := svc.CreatePairCode(ctx, memberUser, "https://box.example.com")
		if err != nil {
			t.Fatalf("CreatePairCode #2: %v", err)
		}
		if err := svc.DisableUser(ctx, boot.User, memberUser.ID); err != nil {
			t.Fatalf("DisableUser: %v", err)
		}
		if _, err := svc.PreviewPairCode(ctx, code2); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("PreviewPairCode(disabled user) err = %v, want ErrUserDisabled", err)
		}
		if _, err := svc.CreateSessionForUser(ctx, memberUser.ID, "127.0.0.1", "UA"); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("CreateSessionForUser(disabled user) err = %v, want ErrUserDisabled", err)
		}
	})

	t.Run("password_login_enabled_policy", func(t *testing.T) {
		// Default is enabled.
		if !svc.PasswordLoginEnabled(ctx) {
			t.Fatalf("expected PasswordLoginEnabled to default to true")
		}
		if !orgAllowsPasswordLogin(Organization{Settings: nil}) {
			t.Fatalf("expected nil settings to allow password login")
		}
		if !orgAllowsPasswordLogin(Organization{Settings: json.RawMessage(`{invalid`)}) {
			t.Fatalf("expected malformed settings JSON to fail open to true")
		}

		// Disable password login in default org settings.
		if _, err := pool.Exec(ctx, `
			UPDATE organizations SET settings = '{"allow_password_login": false}'::jsonb WHERE id = $1
		`, boot.Org.ID); err != nil {
			t.Fatalf("disable password login setting: %v", err)
		}
		if svc.PasswordLoginEnabled(ctx) {
			t.Fatalf("expected PasswordLoginEnabled == false")
		}
		if _, err := svc.Login(ctx, "owner_s", "OwnerPassword!1", "127.0.0.1"); !errors.Is(err, ErrPasswordLoginDisabled) {
			t.Fatalf("Login when password login disabled err = %v, want ErrPasswordLoginDisabled", err)
		}

		// Re-enable password login.
		if _, err := pool.Exec(ctx, `
			UPDATE organizations SET settings = '{"allow_password_login": true}'::jsonb WHERE id = $1
		`, boot.Org.ID); err != nil {
			t.Fatalf("enable password login setting: %v", err)
		}
		if !svc.PasswordLoginEnabled(ctx) {
			t.Fatalf("expected PasswordLoginEnabled == true")
		}
	})
}
