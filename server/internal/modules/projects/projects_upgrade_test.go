package projects

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
)

func TestPG17DeleteProjectAndRemoveMemberInOrg(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Name:    "Disposable Launch Project",
		OwnerID: fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: proj.ID,
		UserID:    fx.memberID,
		Role:      MemberRoleEditor,
	}); err != nil {
		t.Fatalf("UpsertMember failed: %v", err)
	}

	// Wrong org cannot remove member or delete project.
	wrongOrg := uuid.NewString()
	if err := svc.RemoveMemberInOrg(ctx, wrongOrg, proj.ID, fx.memberID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden removing member from wrong org, got %v", err)
	}
	if err := svc.DeleteProject(ctx, wrongOrg, proj.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden deleting project from wrong org, got %v", err)
	}

	// Valid org removes member and deletes project.
	if err := svc.RemoveMemberInOrg(ctx, fx.orgID, proj.ID, fx.memberID); err != nil {
		t.Fatalf("RemoveMemberInOrg failed: %v", err)
	}
	if err := svc.DeleteProject(ctx, fx.orgID, proj.ID); err != nil {
		t.Fatalf("DeleteProject failed: %v", err)
	}
	if _, err := svc.GetProject(ctx, proj.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}
