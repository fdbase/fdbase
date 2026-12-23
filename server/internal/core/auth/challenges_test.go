package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// openIsolatedAuthPG provisions a dedicated temporary PostgreSQL database with all core auth,
// OIDC, and challenge schemas applied, and drops it cleanly in t.Cleanup. This guarantees zero
// interference with concurrent test workers sharing the same PG17 instance.
func openIsolatedAuthPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 auth test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_auth_cov_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db %s: %v", tempDB, err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema: %v", err)
	}
	if err := EnsureAuthChallengesSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureAuthChallengesSchema: %v", err)
	}
	return pool
}

func TestVerifyPKCES256(t *testing.T) {
	verifier := "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	challenge := pkceChallengeS256(verifier)

	if !VerifyPKCES256(verifier, challenge) {
		t.Fatalf("expected valid PKCE S256 verifier to match challenge")
	}
	if VerifyPKCES256("  "+verifier+" \n", " "+challenge+" ") {
		t.Fatalf("expected whitespace-padded PKCE S256 verifier/challenge to be rejected")
	}
	if VerifyPKCES256("wrong-verifier", challenge) {
		t.Fatalf("expected mismatched verifier to return false")
	}
	if VerifyPKCES256("", challenge) {
		t.Fatalf("expected empty verifier to return false")
	}
	if VerifyPKCES256(verifier, "") {
		t.Fatalf("expected empty challenge to return false")
	}
	if VerifyPKCES256("   ", "   ") {
		t.Fatalf("expected whitespace-only inputs to return false")
	}
}

func TestChallenges_SchemaAndLifecycle(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()

	// EnsureAuthChallengesSchema must be idempotent when called repeatedly.
	if err := EnsureAuthChallengesSchema(ctx, pool); err != nil {
		t.Fatalf("second EnsureAuthChallengesSchema failed: %v", err)
	}

	now := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	svc := NewService(pool, nil,
		WithClock(func() time.Time { return now }),
		WithRateLimitDisabled(),
		WithAuthCacheTTL(0),
	)
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Challenge Test Org",
		Mode:     ModeEnterprise,
		Username: "owner_ch",
		Password: "StrongPassword!123",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	t.Run("create_peek_consume_replay_and_origin", func(t *testing.T) {
		code, exp, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind:          ChallengeKindCLIAuthCode,
			OrgID:         boot.Org.ID,
			UserID:        boot.User.ID,
			Origin:        "https://box.example.com",
			CodeChallenge: pkceChallengeS256("my-secret-verifier-rfc7636-min-43-characters-01"),
			UserCode:      "ABCD-1234",
			Payload:       map[string]string{"scope": "cli"},
			// TTL omitted -> falls back to DefaultPairCodeTTL (120s).
		})
		if err != nil {
			t.Fatalf("CreateChallenge: %v", err)
		}
		if len(code) < 20 {
			t.Fatalf("expected high-entropy generated code, got len=%d", len(code))
		}
		if !exp.Equal(now.Add(DefaultPairCodeTTL)) {
			t.Fatalf("expiresAt = %v, want %v", exp, now.Add(DefaultPairCodeTTL))
		}

		// Empty / wrong kind / nonexistent peeks fail with ErrInvalidChallenge.
		if _, err := svc.PeekChallenge(ctx, ChallengeKindCLIAuthCode, "   "); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PeekChallenge(empty) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.PeekChallenge(ctx, ChallengeKindPairCode, code); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PeekChallenge(wrong kind) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.PeekChallenge(ctx, ChallengeKindCLIAuthCode, "nonexistent-code"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PeekChallenge(unknown) err = %v, want ErrInvalidChallenge", err)
		}

		// Peek is non-consuming and returns all persisted metadata.
		for i := 0; i < 2; i++ {
			ch, err := svc.PeekChallenge(ctx, ChallengeKindCLIAuthCode, code)
			if err != nil {
				t.Fatalf("PeekChallenge #%d: %v", i+1, err)
			}
			if ch.Kind != ChallengeKindCLIAuthCode || ch.OrgID != boot.Org.ID || ch.UserID != boot.User.ID {
				t.Fatalf("unexpected peeked identity: %+v", ch)
			}
			if ch.Origin != "https://box.example.com" || ch.UserCode != "ABCD-1234" {
				t.Fatalf("unexpected peeked origin/userCode: %+v", ch)
			}
			if ch.ConsumedAt != nil {
				t.Fatalf("peeked challenge must not be marked consumed")
			}
			if !VerifyPKCES256("my-secret-verifier-rfc7636-min-43-characters-01", ch.CodeChallenge) {
				t.Fatalf("stored PKCE challenge did not verify")
			}
			var payload map[string]string
			if err := json.Unmarshal(ch.Payload, &payload); err != nil || payload["scope"] != "cli" {
				t.Fatalf("unexpected payload: %s (err=%v)", string(ch.Payload), err)
			}
		}

		// Consume with empty code or wrong origin must fail without consuming the challenge.
		if _, err := svc.ConsumeChallenge(ctx, ChallengeKindCLIAuthCode, "", ""); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ConsumeChallenge(empty) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.ConsumeChallenge(ctx, ChallengeKindCLIAuthCode, code, "https://evil.example.com"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ConsumeChallenge(wrong origin) err = %v, want ErrInvalidChallenge", err)
		}

		// Consume with matching origin succeeds atomically.
		consumed, err := svc.ConsumeChallenge(ctx, ChallengeKindCLIAuthCode, code, "https://box.example.com")
		if err != nil {
			t.Fatalf("ConsumeChallenge(valid): %v", err)
		}
		if consumed.ConsumedAt == nil || consumed.UserID != boot.User.ID || consumed.OrgID != boot.Org.ID || consumed.UserCode != "ABCD-1234" {
			t.Fatalf("unexpected consumed challenge: %+v", consumed)
		}

		// Replay of already-consumed challenge must fail.
		if _, err := svc.ConsumeChallenge(ctx, ChallengeKindCLIAuthCode, code, "https://box.example.com"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ConsumeChallenge(replay) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.PeekChallenge(ctx, ChallengeKindCLIAuthCode, code); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PeekChallenge(after consume) err = %v, want ErrInvalidChallenge", err)
		}
	})

	t.Run("custom_code_raw_payload_and_constraints", func(t *testing.T) {
		rawCode := "custom-fixed-code-" + uuid.NewString()
		gotCode, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind:    ChallengeKindCLIDeviceCode,
			RawCode: rawCode,
			Payload: json.RawMessage(`{"device":"macbook"}`),
			TTL:     30 * time.Second,
		})
		if err != nil {
			t.Fatalf("CreateChallenge(custom): %v", err)
		}
		if gotCode != rawCode {
			t.Fatalf("gotCode = %q, want %q", gotCode, rawCode)
		}

		// Duplicate code_hash triggers ErrConflict.
		if _, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind:    ChallengeKindCLIDeviceCode,
			RawCode: rawCode,
			TTL:     30 * time.Second,
		}); !errors.Is(err, ErrConflict) {
			t.Fatalf("CreateChallenge(duplicate) err = %v, want ErrConflict", err)
		}

		// Invalid kind violates CHECK constraint -> ErrInvalidInput.
		if _, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: "bogus_kind",
			TTL:  30 * time.Second,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("CreateChallenge(invalid kind) err = %v, want ErrInvalidInput", err)
		}

		// Consuming a challenge without org/user/user_code succeeds with empty optional fields.
		ch, err := svc.ConsumeChallenge(ctx, ChallengeKindCLIDeviceCode, rawCode, "")
		if err != nil {
			t.Fatalf("ConsumeChallenge(minimal): %v", err)
		}
		if ch.OrgID != "" || ch.UserID != "" || ch.UserCode != "" {
			t.Fatalf("expected empty optional fields, got %+v", ch)
		}
		if string(ch.Payload) != `{"device": "macbook"}` && string(ch.Payload) != `{"device":"macbook"}` {
			t.Fatalf("unexpected raw json payload: %s", string(ch.Payload))
		}
	})

	t.Run("expiration_and_prune", func(t *testing.T) {
		short1, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: ChallengeKindPairCode,
			TTL:  10 * time.Second,
		})
		if err != nil {
			t.Fatalf("CreateChallenge short1: %v", err)
		}
		short2, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: ChallengeKindPairCode,
			TTL:  20 * time.Second,
		})
		if err != nil {
			t.Fatalf("CreateChallenge short2: %v", err)
		}
		longCode, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: ChallengeKindPairCode,
			TTL:  10 * time.Minute,
		})
		if err != nil {
			t.Fatalf("CreateChallenge long: %v", err)
		}

		// Advance clock past short1 & short2, before longCode.
		now = now.Add(30 * time.Second)

		if _, err := svc.PeekChallenge(ctx, ChallengeKindPairCode, short1); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("PeekChallenge(expired) err = %v, want ErrInvalidChallenge", err)
		}
		if _, err := svc.ConsumeChallenge(ctx, ChallengeKindPairCode, short2, ""); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ConsumeChallenge(expired) err = %v, want ErrInvalidChallenge", err)
		}

		pruned, err := svc.PruneExpiredChallenges(ctx)
		if err != nil {
			t.Fatalf("PruneExpiredChallenges: %v", err)
		}
		if pruned < 2 {
			t.Fatalf("pruned = %d, want >= 2", pruned)
		}

		// Long-lived challenge survived pruning and remains consumable.
		if _, err := svc.ConsumeChallenge(ctx, ChallengeKindPairCode, longCode, ""); err != nil {
			t.Fatalf("ConsumeChallenge(long after prune): %v", err)
		}
	})

	t.Run("web_session_ticket_create_and_exchange", func(t *testing.T) {
		// Missing IDs -> ErrInvalidInput.
		if _, err := svc.CreateWebSessionTicket(ctx, User{}, "https://app.example.com"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("CreateWebSessionTicket(empty user) err = %v, want ErrInvalidInput", err)
		}
		// Disabled user -> ErrUserDisabled.
		disabledUser := boot.User
		disabledUser.Status = StatusDisabled
		if _, err := svc.CreateWebSessionTicket(ctx, disabledUser, "https://app.example.com"); !errors.Is(err, ErrUserDisabled) {
			t.Fatalf("CreateWebSessionTicket(disabled) err = %v, want ErrUserDisabled", err)
		}

		// Valid ticket minting and single-use exchange.
		ticketRes, err := svc.CreateWebSessionTicket(ctx, boot.User, "https://app.example.com")
		if err != nil {
			t.Fatalf("CreateWebSessionTicket: %v", err)
		}
		if ticketRes.Ticket == "" || !ticketRes.ExpiresAt.Equal(now.Add(DefaultWebSessionTicketTTL)) {
			t.Fatalf("unexpected ticket result: %+v", ticketRes)
		}

		loginRes, err := svc.ExchangeWebSessionTicket(ctx, ticketRes.Ticket, "198.51.100.20", "FDBaseDesktop/1.0 (Macintosh)")
		if err != nil {
			t.Fatalf("ExchangeWebSessionTicket: %v", err)
		}
		if loginRes.SessionToken == "" || loginRes.User.ID != boot.User.ID {
			t.Fatalf("unexpected login result from ticket exchange: %+v", loginRes)
		}

		// Issued session authenticates cleanly.
		p, err := svc.AuthenticateSession(ctx, loginRes.SessionToken)
		if err != nil || p.User.ID != boot.User.ID {
			t.Fatalf("AuthenticateSession after ticket exchange: principal=%+v err=%v", p, err)
		}

		// Replay of consumed ticket fails.
		if _, err := svc.ExchangeWebSessionTicket(ctx, ticketRes.Ticket, "198.51.100.20", "UA"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ExchangeWebSessionTicket(replay) err = %v, want ErrInvalidChallenge", err)
		}

		// Ticket without user_id fails with ErrInvalidChallenge.
		orphanTicket, _, err := svc.CreateChallenge(ctx, CreateChallengeInput{
			Kind: ChallengeKindWebSessionTicket,
			TTL:  DefaultWebSessionTicketTTL,
		})
		if err != nil {
			t.Fatalf("CreateChallenge(orphan ticket): %v", err)
		}
		if _, err := svc.ExchangeWebSessionTicket(ctx, orphanTicket, "127.0.0.1", "UA"); !errors.Is(err, ErrInvalidChallenge) {
			t.Fatalf("ExchangeWebSessionTicket(orphan) err = %v, want ErrInvalidChallenge", err)
		}
	})
}
