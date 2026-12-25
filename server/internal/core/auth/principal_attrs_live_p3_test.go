package auth_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
)

func TestAuthenticateSessionAndAPIToken_PopulatePrincipalAttrs_P3(t *testing.T) {
	pool := openTestPG(t)
	isolateBootstrapState(t, pool)
	svc := auth.NewService(pool, nil)
	ctx := context.Background()

	boot, err := svc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Attrs Org",
		Username:    "owner-attrs",
		Email:       "owner@attrs.local",
		DisplayName: "Owner Attrs",
		Password:    "StrongPass!123",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	var deptID string
	if err := pool.QueryRow(ctx, `INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'finance') RETURNING id::text`, boot.Org.ID).Scan(&deptID); err != nil {
		t.Fatalf("insert department: %v", err)
	}
	prefsRaw, _ := json.Marshal(map[string]any{
		"theme": "dark",
		"attrs": map[string]any{
			"regions": []string{"EU", "APAC"},
			"tier":    "gold",
			// Attempt to spoof authoritative kernel attributes via preferences.attrs:
			"role":          "superadmin_spoof",
			"department":    "spoofed_dept",
			"department_id": "00000000-0000-0000-0000-000000000000",
		},
	})
	if _, err := pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid, preferences = $3::jsonb WHERE id = $1::uuid`, boot.User.ID, deptID, string(prefsRaw)); err != nil {
		t.Fatalf("update user dept & prefs: %v", err)
	}
	svc.InvalidateUser(boot.User.ID)

	verifyPrincipal := func(label string, p auth.Principal) {
		t.Helper()
		if len(p.Attrs) == 0 {
			t.Fatalf("%s: expected Principal.Attrs to be populated, got empty", label)
		}
		if got, _ := p.Attr("department_id"); got != deptID {
			t.Fatalf("%s: attrs.department_id = %v, want %q", label, got, deptID)
		}
		if got, _ := p.Attr("department"); got != "finance" {
			t.Fatalf("%s: attrs.department = %v, want finance (must not be spoofed)", label, got)
		}
		if got, _ := p.Attr("role"); got != auth.RoleOwner {
			t.Fatalf("%s: attrs.role = %v, want %q (must not be spoofed)", label, got, auth.RoleOwner)
		}
		if got, _ := p.Attr("org_id"); got != boot.Org.ID {
			t.Fatalf("%s: attrs.org_id = %v, want %q", label, got, boot.Org.ID)
		}
		if got, _ := p.Attr("tier"); got != "gold" {
			t.Fatalf("%s: attrs.tier = %v, want gold", label, got)
		}
		regions, ok := p.Attrs["regions"].([]any)
		if !ok || len(regions) != 2 || regions[0] != "EU" {
			t.Fatalf("%s: attrs.regions = %#v, want [EU APAC]", label, p.Attrs["regions"])
		}
	}

	// 1. Session authentication (cold miss + warm L1 cache hit + mutation isolation).
	pSess1, err := svc.AuthenticateSession(ctx, boot.SessionToken)
	if err != nil {
		t.Fatalf("AuthenticateSession cold: %v", err)
	}
	verifyPrincipal("session-cold", pSess1)
	pSess1.Attrs["tier"] = "mutated"

	pSess2, err := svc.AuthenticateSession(ctx, boot.SessionToken)
	if err != nil {
		t.Fatalf("AuthenticateSession warm: %v", err)
	}
	verifyPrincipal("session-warm", pSess2)

	// 2. API Token authentication (cold miss + warm L1 cache hit).
	pat, err := svc.CreateAPIToken(ctx, boot.User, "attrs-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	pTok1, err := svc.AuthenticateAPIToken(ctx, pat.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken cold: %v", err)
	}
	verifyPrincipal("token-cold", pTok1)
	pTok1.Attrs["tier"] = "mutated"

	pTok2, err := svc.AuthenticateAPIToken(ctx, pat.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken warm: %v", err)
	}
	verifyPrincipal("token-warm", pTok2)
}
