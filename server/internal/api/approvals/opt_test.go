package approvals

import (
	"context"
	"testing"

	coreapprovals "github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
)

func TestOptimizedApprovalsHelpers(t *testing.T) {
	h := &Handler{}
	h.RegisterRaw(nil, nil)

	// verifyApprovalReadAccess nil-auth fast path & cross-org rejection.
	if err := h.verifyApprovalReadAccess(context.Background(), coreapprovals.ApprovalRequest{OrgID: "org-1"}); err != nil {
		t.Fatalf("nil auth should allow read: %v", err)
	}
	h.Auth = &auth.Service{}
	ctx := auth.WithPrincipal(context.Background(), auth.Principal{
		Org:  auth.Organization{ID: "org-a"},
		User: auth.User{ID: "u-1", Role: auth.RoleMember},
	})
	if err := h.verifyApprovalReadAccess(ctx, coreapprovals.ApprovalRequest{OrgID: "org-b"}); err == nil {
		t.Fatalf("expected cross-org rejection")
	}
	if err := h.verifyApprovalReadAccess(ctx, coreapprovals.ApprovalRequest{OrgID: "org-a"}); err != nil {
		t.Fatalf("same-org with empty space should pass: %v", err)
	}
}
