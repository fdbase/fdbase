package kb_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/google/uuid"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
)

func TestUpsertACLPolicy_BatchTransactionalReproject_MultiFiles_PG17(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	var deptID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Batch-Eng') RETURNING id::text
	`, tk.Org.ID).Scan(&deptID); err != nil {
		t.Fatalf("insert dept: %v", err)
	}
	u1 := tk.CreateUser(t, "batch-u1-"+uuid.NewString()[:6], "bu1@example.com", "StrongPass!123", coreauth.RoleMember)
	u2 := tk.CreateUser(t, "batch-u2-"+uuid.NewString()[:6], "bu2@example.com", "StrongPass!123", coreauth.RoleMember)
	if _, err := tk.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = ANY($1::uuid[])`, []string{u1.User.ID, u2.User.ID}, deptID); err != nil {
		t.Fatalf("assign dept: %v", err)
	}

	sp := tk.CreateSpace(t, "acl-batch-"+uuid.NewString()[:6], "ACL Batch Space")

	// Seed 25 files inside restricted folder `secrets/`.
	const fileCount = 25
	vfs := vfsPlugin.VFS()
	for i := 0; i < fileCount; i++ {
		rel := fmt.Sprintf("secrets/doc-%02d.md", i)
		if _, err := vfs.WriteFile(ctx, sp.Slug, rel, []byte(fmt.Sprintf("# Secret %d\nBody", i)), "text/markdown", tk.Owner.User.ID); err != nil {
			t.Fatalf("WriteFile(%s): %v", rel, err)
		}
	}

	// Verify batch cross-tenant IDOR check rejects unknown user UUID cleanly.
	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFolder,
		TargetPath: "secrets",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{
			{SubjectType: kb.ACLSubjectUser, SubjectID: u1.User.ID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermRead},
			{SubjectType: kb.ACLSubjectUser, SubjectID: uuid.NewString(), Effect: kb.ACLEffectAllow, Permission: kb.ACLPermRead},
		},
	}); !errors.Is(err, kb.ErrACLForbidden) {
		t.Fatalf("expected ErrACLForbidden for out-of-org user in batch verify, got %v", err)
	}

	// Upsert restricted folder ACL allowing dept minus u2 (exercises dept expansion + cached dept lookups + pgx.Batch tx).
	pol, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFolder,
		TargetPath: "secrets",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{
			{SubjectType: kb.ACLSubjectDepartment, SubjectID: deptID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermRead},
			{SubjectType: kb.ACLSubjectUser, SubjectID: u2.User.ID, Effect: kb.ACLEffectDeny, Permission: kb.ACLPermRead},
		},
	})
	if err != nil {
		t.Fatalf("UpsertACLPolicy: %v", err)
	}

	// Verify all 25 files in space_file_fts and kb_doc_governance were updated atomically.
	rows, err := tk.Pool.Query(ctx, `
		SELECT f.rel_path, COALESCE(f.acl_scope_id::text, ''), f.allowed_principals,
		       COALESCE(g.acl_scope_id::text, '')
		FROM space_file_fts f
		LEFT JOIN kb_doc_governance g ON g.file_id = f.file_id
		WHERE f.space_id = $1::uuid AND f.rel_path LIKE 'secrets/%'
	`, sp.ID)
	if err != nil {
		t.Fatalf("query space_file_fts: %v", err)
	}
	defer rows.Close()

	checked := 0
	for rows.Next() {
		var relPath, ftsScope, govScope string
		var principals []string
		if err := rows.Scan(&relPath, &ftsScope, &principals, &govScope); err != nil {
			t.Fatalf("scan: %v", err)
		}
		checked++
		if ftsScope != pol.ID {
			t.Fatalf("%s fts acl_scope_id=%q, want %q", relPath, ftsScope, pol.ID)
		}
		if !slices.Contains(principals, "user:"+u1.User.ID) || slices.Contains(principals, "user:"+u2.User.ID) {
			t.Fatalf("%s unexpected allowed_principals=%v (want user:%s, exclude user:%s)", relPath, principals, u1.User.ID, u2.User.ID)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows.Err: %v", err)
	}
	if checked != fileCount {
		t.Fatalf("expected %d reprojected files in space_file_fts, got %d", fileCount, checked)
	}
}
