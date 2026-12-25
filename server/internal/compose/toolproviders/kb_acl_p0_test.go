package toolproviders

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestKBProvider_EnforcesL2PathACL_And_Decisions20PublicChannelNarrowing(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	var deptAID, deptBID string
	if err := k.Pool.QueryRow(ctx, `INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Finance-TP') RETURNING id::text`, k.Org.ID).Scan(&deptAID); err != nil {
		t.Fatalf("insert dept A: %v", err)
	}
	if err := k.Pool.QueryRow(ctx, `INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Sales-TP') RETURNING id::text`, k.Org.ID).Scan(&deptBID); err != nil {
		t.Fatalf("insert dept B: %v", err)
	}

	userA := k.CreateUser(t, "tp-fin-"+uuid.NewString()[:6], "tpfin@test.local", "StrongPass!123", auth.RoleMember)
	userB := k.CreateUser(t, "tp-sales-"+uuid.NewString()[:6], "tpsales@test.local", "StrongPass!123", auth.RoleMember)
	if _, err := k.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, userA.User.ID, deptAID); err != nil {
		t.Fatalf("assign dept A: %v", err)
	}
	if _, err := k.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, userB.User.ID, deptBID); err != nil {
		t.Fatalf("assign dept B: %v", err)
	}

	sp := k.CreateSpace(t, "tp-acl-"+uuid.NewString()[:6], "ToolProvider ACL Space")
	for _, did := range []string{deptAID, deptBID} {
		if _, err := k.Auth.UpsertSpaceGrant(ctx, k.Owner.User, auth.UpsertSpaceGrantInput{
			SpaceID:     sp.ID,
			SubjectType: auth.SubjectDepartment,
			SubjectID:   did,
			Permission:  auth.PermRead,
		}); err != nil {
			t.Fatalf("UpsertSpaceGrant: %v", err)
		}
	}

	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   k.DataDir,
		Pool:      k.Pool,
		BlobStore: k.BlobStore,
		Auth:      k.Auth,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	searchSvc := kb.NewSearchService(k.Pool)

	if _, err := vfsSvc.WriteFile(ctx, sp.Slug, "public/handbook.md", []byte("Public handbook content"), "text/markdown", k.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile public: %v", err)
	}
	if _, err := vfsSvc.WriteFile(ctx, sp.Slug, "finance/handbook.md", []byte("TOP SECRET PAYROLL 2026"), "text/markdown", k.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile finance: %v", err)
	}
	if _, err := vfsSvc.UpsertACLPolicy(ctx, sp.Slug, k.Owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFolder,
		TargetPath: "finance",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{
			{SubjectType: kb.ACLSubjectDepartment, SubjectID: deptAID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermRead},
			{SubjectType: kb.ACLSubjectUser, SubjectID: k.Owner.User.ID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("UpsertACLPolicy: %v", err)
	}

	kp := &KBProvider{Search: searchSvc, VFS: vfsSvc}

	makeInv := func(actor testkernel.TestActor, deptID, visibility, tool string, args any) contracts.ToolInvocation {
		raw, _ := json.Marshal(args)
		return contracts.ToolInvocation{
			OrgID:                  k.Org.ID,
			SpaceID:                sp.ID,
			SpaceSlug:              sp.Slug,
			ConversationVisibility: visibility,
			UserID:                 actor.User.ID,
			UserRole:               actor.User.Role,
			CallerIdentity: contracts.CallerIdentity{
				OrgID:        k.Org.ID,
				UserID:       actor.User.ID,
				DepartmentID: deptID,
				Role:         actor.User.Role,
			},
			ToolName:  tool,
			Arguments: raw,
		}
	}

	// 1. Dept B (L1 read, L2 denied on finance/) in private DM:
	//    MUST NOT see finance/ in kb_search, space_read_file list, or space_read_file read!
	res, err := kp.Execute(ctx, makeInv(userB, deptBID, conversations.VisibilityPrivate, "kb_search", map[string]any{"query": "handbook"}))
	if err != nil || res.IsError {
		t.Fatalf("userB kb_search unexpected err: res=%+v err=%v", res, err)
	}
	if strings.Contains(res.Content, "finance/handbook.md") || strings.Contains(res.Content, "TOP SECRET") {
		t.Fatalf("L2 ACL BYPASS: userB kb_search leaked restricted file: %s", res.Content)
	}
	if !strings.Contains(res.Content, "public/handbook.md") {
		t.Fatalf("userB kb_search should return public/handbook.md, got: %s", res.Content)
	}

	res, err = kp.Execute(ctx, makeInv(userB, deptBID, conversations.VisibilityPrivate, "space_read_file", map[string]any{"path": ""}))
	if err != nil || res.IsError {
		t.Fatalf("userB list unexpected err: res=%+v err=%v", res, err)
	}
	if strings.Contains(res.Content, "finance") {
		t.Fatalf("L2 ACL BYPASS: userB space_read_file root listing leaked restricted folder: %s", res.Content)
	}

	res, err = kp.Execute(ctx, makeInv(userB, deptBID, conversations.VisibilityPrivate, "space_read_file", map[string]any{"path": "finance/handbook.md"}))
	if err != nil {
		t.Fatalf("userB read err: %v", err)
	}
	if !res.IsError || strings.Contains(res.Content, "TOP SECRET") {
		t.Fatalf("L2 ACL BYPASS: userB read restricted finance/handbook.md succeeded: %+v", res)
	}

	// 2. Org Owner (L1 admin, L2 admin on finance/) inside a PUBLIC #channel (visibility == 'space'):
	//    DECISIONS #20 strictly narrows principals to ['space:<id>'] -> MUST NOT leak finance/!
	res, err = kp.Execute(ctx, makeInv(k.Owner, "", conversations.VisibilitySpace, "kb_search", map[string]any{"query": "handbook"}))
	if err != nil || res.IsError {
		t.Fatalf("owner public channel kb_search err: res=%+v err=%v", res, err)
	}
	if strings.Contains(res.Content, "finance/handbook.md") {
		t.Fatalf("DECISIONS #20 VIOLATION: owner kb_search in public #channel leaked finance/handbook.md: %s", res.Content)
	}
	if !strings.Contains(res.Content, "public/handbook.md") {
		t.Fatalf("owner public channel kb_search should return public/handbook.md, got: %s", res.Content)
	}

	res, err = kp.Execute(ctx, makeInv(k.Owner, "", conversations.VisibilitySpace, "space_read_file", map[string]any{"path": ""}))
	if err != nil || res.IsError {
		t.Fatalf("owner public channel list err: res=%+v err=%v", res, err)
	}
	if strings.Contains(res.Content, "finance") {
		t.Fatalf("DECISIONS #20 VIOLATION: owner space_read_file list in public #channel leaked finance folder: %s", res.Content)
	}

	res, err = kp.Execute(ctx, makeInv(k.Owner, "", conversations.VisibilitySpace, "space_read_file", map[string]any{"path": "finance/handbook.md"}))
	if err != nil {
		t.Fatalf("owner public channel read err: %v", err)
	}
	if !res.IsError || strings.Contains(res.Content, "TOP SECRET") {
		t.Fatalf("DECISIONS #20 VIOLATION: owner space_read_file in public #channel leaked finance/handbook.md: %+v", res)
	}

	// 3. Dept A user in PRIVATE DM CAN search, list, and read finance/handbook.md.
	res, err = kp.Execute(ctx, makeInv(userA, deptAID, conversations.VisibilityPrivate, "kb_search", map[string]any{"query": "handbook"}))
	if err != nil || res.IsError || !strings.Contains(res.Content, "finance/handbook.md") {
		t.Fatalf("userA private kb_search should see finance/handbook.md, got res=%+v err=%v", res, err)
	}
	res, err = kp.Execute(ctx, makeInv(userA, deptAID, conversations.VisibilityPrivate, "space_read_file", map[string]any{"path": "finance/handbook.md"}))
	if err != nil || res.IsError || !strings.Contains(res.Content, "TOP SECRET PAYROLL 2026") {
		t.Fatalf("userA private space_read_file should read finance/handbook.md, got res=%+v err=%v", res, err)
	}
}
