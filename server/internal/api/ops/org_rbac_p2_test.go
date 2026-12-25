package ops_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestOrgWideDashboardEndpoints_RequireAdminOrOwner_P2(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	member := tk.CreateUser(t, "ops-member-p2", "opsmem@test.local", "StrongPass!123", auth.RoleMember)

	orgWidePaths := []string{
		"/api/v1/dashboard/dual-ledger",
		"/api/v1/dashboard/overview",
		"/api/v1/dashboard/overview?space_slug=all",
		"/api/v1/dashboard/governance-health",
		"/api/v1/dashboard/governance-health?space_slug=all",
		"/api/v1/dashboard/brief",
		"/api/v1/dashboard/brief?space_slug=all",
		"/api/v1/dashboard/audit-events",
		"/api/v1/dashboard/audit-events?space_slug=all",
	}

	for _, p := range orgWidePaths {
		resp, raw := tk.AuthRequest(t, member, http.MethodGet, p, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("member GET %s expected 403 Forbidden, got %d: %s", p, resp.StatusCode, raw)
		}
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, p, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("owner GET %s expected 200 OK, got %d: %s", p, resp.StatusCode, raw)
		}
	}

	// Direct DashboardService.ResolveOptionalSpaceID defense-in-depth check:
	dashSvc := &compose.DashboardService{
		Auth:       tk.Auth,
		Store:      tk.Store,
		DualLedger: tk.DualLedger,
	}
	spAllowed := tk.CreateSpace(t, "dash-allowed-p2", "Allowed Space")
	tk.GrantSpaceAccess(t, spAllowed.Slug, member.User.ID, auth.PermRead)

	memberCtx := auth.WithPrincipal(context.Background(), auth.Principal{
		User:       member.User,
		Org:        tk.Org,
		AuthMethod: auth.AuthMethodCookie,
	})
	if _, err := dashSvc.GetOverview(memberCtx, tk.Org.ID, 7, ""); err == nil {
		t.Fatal("DashboardService.GetOverview with empty spaceSlug must deny member")
	}
	if _, err := dashSvc.GetOverview(memberCtx, tk.Org.ID, 7, "all"); err == nil {
		t.Fatal("DashboardService.GetOverview with spaceSlug=all must deny member")
	}
	if _, err := dashSvc.GetOverview(memberCtx, tk.Org.ID, 7, spAllowed.Slug); err != nil {
		t.Fatalf("DashboardService.GetOverview on permitted space should succeed for member: %v", err)
	}
}
