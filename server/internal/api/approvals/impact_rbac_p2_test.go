package approvals_test

import (
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAuditImpactSummary_RequiresAdminOrOwner_P2(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	member := tk.CreateUser(t, "appr-member-p2", "apprmem@test.local", "StrongPass!123", auth.RoleMember)

	resp, raw := tk.AuthRequest(t, member, http.MethodGet, "/api/v1/audit/impact-summary?days=7", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member GET /api/v1/audit/impact-summary expected 403, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/audit/impact-summary?days=7", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner GET /api/v1/audit/impact-summary expected 200, got %d: %s", resp.StatusCode, raw)
	}
}
