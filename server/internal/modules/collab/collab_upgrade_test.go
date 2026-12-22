package collab

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestPG17CommentUpdateDeleteAndResolvedFilter(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)
	uri := fmt.Sprintf("fdb://%s/vfs/file/spec.md", fx.spaceSlug)

	c1, err := svc.CreateComment(ctx, CreateCommentInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		TargetURI: uri,
		AuthorID:  fx.userA,
		Body:      "Initial review comment",
	})
	if err != nil {
		t.Fatalf("CreateComment c1 failed: %v", err)
	}
	c2, err := svc.CreateComment(ctx, CreateCommentInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		TargetURI: uri,
		AuthorID:  fx.userB,
		Body:      "Resolved comment",
	})
	if err != nil {
		t.Fatalf("CreateComment c2 failed: %v", err)
	}

	// Non-author non-admin cannot edit or delete c1.
	edited := "Unauthorized edit"
	if _, err := svc.UpdateComment(ctx, c1.ID, fx.userB, false, UpdateCommentInput{Body: &edited}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-author edit, got %v", err)
	}
	if err := svc.DeleteComment(ctx, c1.ID, fx.userB, false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-author delete, got %v", err)
	}

	// Author edits c1; admin resolves c2.
	newBody := "Updated review comment"
	updated, err := svc.UpdateComment(ctx, c1.ID, fx.userA, false, UpdateCommentInput{Body: &newBody})
	if err != nil || updated.Body != newBody {
		t.Fatalf("UpdateComment by author failed: %+v err=%v", updated, err)
	}
	resolvedTrue := true
	if _, err := svc.UpdateComment(ctx, c2.ID, fx.userA, true, UpdateCommentInput{Resolved: &resolvedTrue}); err != nil {
		t.Fatalf("UpdateComment resolve by admin failed: %v", err)
	}

	// Filter resolved vs unresolved.
	resolvedFalse := false
	unresolvedList, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, TargetURI: uri, Resolved: &resolvedFalse})
	if err != nil || len(unresolvedList) != 1 || unresolvedList[0].ID != c1.ID {
		t.Fatalf("expected 1 unresolved comment (c1), got %+v err=%v", unresolvedList, err)
	}
	resolvedList, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, TargetURI: uri, Resolved: &resolvedTrue})
	if err != nil || len(resolvedList) != 1 || resolvedList[0].ID != c2.ID {
		t.Fatalf("expected 1 resolved comment (c2), got %+v err=%v", resolvedList, err)
	}

	// Author deletes c1.
	if err := svc.DeleteComment(ctx, c1.ID, fx.userA, false); err != nil {
		t.Fatalf("DeleteComment by author failed: %v", err)
	}
	if _, err := svc.GetComment(ctx, c1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}
