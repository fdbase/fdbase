package auth

import (
	"context"
	"errors"
	"testing"
)

func TestOIDC_ResolveUserIdentity_EnforcesOrgIsolation(t *testing.T) {
	pool := openW0AAuthPG(t)
	ctx := context.Background()

	authSvc := NewService(pool, nil)
	defer func() { _ = authSvc.Close(ctx) }()
	oidcSvc := NewOIDCService(pool, authSvc, nil)

	bootA, err := authSvc.Bootstrap(ctx, BootstrapInput{
		OrgName:     "Org Alpha",
		Mode:        ModeEnterprise,
		Username:    "owner_alpha",
		DisplayName: "Owner Alpha",
		Password:    "StrongAlpha!2026",
	})
	if err != nil {
		t.Fatalf("Bootstrap Org A: %v", err)
	}

	// Create a second organization (Org Beta) directly in DB.
	var orgBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('org-beta', 'Org Beta', 'enterprise', 'USD', 'en-US', 'UTC')
		RETURNING id::text
	`).Scan(&orgBID); err != nil {
		t.Fatalf("insert Org B: %v", err)
	}

	// Bind an OIDC identity to Org Alpha's owner under tenant_key='corp-sso', external_uid='sub-shared'.
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_identities (user_id, provider, tenant_key, external_uid, profile)
		VALUES ($1::uuid, 'oidc', 'corp-sso', 'sub-shared', '{}'::jsonb)
	`, bootA.User.ID); err != nil {
		t.Fatalf("bind org A oidc identity: %v", err)
	}

	claims := oidcIDTokenClaims{
		Issuer:        "https://idp.example.com",
		Subject:       "sub-shared",
		Email:         "shared@example.com",
		EmailVerified: false,
		Name:          "Shared Subject",
	}

	// 1. Logging into Org Alpha's provider resolves Org Alpha's user.
	resA, provisionedA, err := oidcSvc.resolveUserAndMaybeIssueSession(ctx, OIDCProvider{
		OrgID:         bootA.Org.ID,
		Slug:          "corp-sso",
		AutoProvision: false,
		DefaultRole:   RoleMember,
	}, claims, "127.0.0.1", "test-agent", false)
	if err != nil {
		t.Fatalf("resolveUser for Org A failed: %v", err)
	}
	if provisionedA || resA.User.ID != bootA.User.ID || resA.Org.ID != bootA.Org.ID {
		t.Fatalf("expected Org A user %s, got user=%s org=%s provisioned=%v", bootA.User.ID, resA.User.ID, resA.Org.ID, provisionedA)
	}

	// 2. Logging into Org Beta's provider with the SAME (slug, sub) MUST NOT cross-org resolve Org Alpha's user!
	_, _, err = oidcSvc.resolveUserAndMaybeIssueSession(ctx, OIDCProvider{
		OrgID:         orgBID,
		Slug:          "corp-sso",
		AutoProvision: false,
		DefaultRole:   RoleMember,
	}, claims, "127.0.0.1", "test-agent", false)
	if !errors.Is(err, ErrOIDCProvisionDisabled) {
		t.Fatalf("expected ErrOIDCProvisionDisabled (no cross-org user resolution), got err=%v", err)
	}
}
