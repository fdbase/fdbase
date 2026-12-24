package projects

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool      *pgxpool.Pool
	orgID     string
	spaceID   string
	spaceSlug string
	otherSlug string
	ownerID   string
	memberID  string
	outsider  string
}

func openTestPG(t *testing.T) testPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("projects.Migrate failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "proj-org-" + suffix
	spaceSlug := "proj-space-" + suffix
	otherSlug := "proj-other-" + suffix

	var orgID, ownerID, memberID, outsiderID, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Projects Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Project Owner', 'owner', 'active')
		RETURNING id::text
	`, orgID, "proj_owner_"+suffix, "proj_owner_"+suffix+"@test.local").Scan(&ownerID); err != nil {
		t.Fatalf("seed owner user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Project Member', 'member', 'active')
		RETURNING id::text
	`, orgID, "proj_member_"+suffix, "proj_member_"+suffix+"@test.local").Scan(&memberID); err != nil {
		t.Fatalf("seed member user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Org Admin Outsider', 'admin', 'active')
		RETURNING id::text
	`, orgID, "proj_outsider_"+suffix, "proj_outsider_"+suffix+"@test.local").Scan(&outsiderID); err != nil {
		t.Fatalf("seed outsider user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, allow_cross_ref)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Projects Test Space', $4, false)
		RETURNING id::text
	`, orgID, ownerID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return testPGFixture{
		pool:      pool,
		orgID:     orgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		otherSlug: otherSlug,
		ownerID:   ownerID,
		memberID:  memberID,
		outsider:  outsiderID,
	}
}

func TestModuleManifestValidationAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(nil, bus)
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.SchemaVersion != extsdk.SchemaVersionV1 {
		t.Fatalf("expected schemaVersion %q, got %q", extsdk.SchemaVersionV1, manifest.SchemaVersion)
	}
	if manifest.ID != "fdbase.projects" || manifest.Slug != "projects" {
		t.Fatalf("unexpected id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if manifest.Runtime.Tier != extsdk.TierInProcess {
		t.Fatalf("expected tier in_process, got %q", manifest.Runtime.Tier)
	}
	if manifest.Storage == nil || manifest.Storage.PGIsolation != extsdk.IsolationModuleNamespace {
		t.Fatalf("expected storage.pgIsolation module_namespace, got %+v", manifest.Storage)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register(mod) failed: %v", err)
	}

	vfsSubs := reg.SubscribersForEvent(extsdk.EventVFSFileUpserted)
	if len(vfsSubs) != 1 || vfsSubs[0].Slug != "projects" || vfsSubs[0].Handler == nil {
		t.Fatalf("expected projects subscribed to vfs.file.upserted, got %+v", vfsSubs)
	}
	kbSubs := reg.SubscribersForEvent(extsdk.EventKBSourceIndexed)
	if len(kbSubs) != 1 || kbSubs[0].Slug != "projects" || kbSubs[0].Handler == nil {
		t.Fatalf("expected projects subscribed to kb.source.indexed, got %+v", kbSubs)
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	hs, err := reg.CheckHealth(ctx, "projects")
	if err != nil || !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v (err=%v)", hs, err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
	if hs2 := mod.Health(ctx); hs2.State != "stopped" {
		t.Fatalf("expected stopped state after Stop, got %+v", hs2)
	}
}

func TestUTF8TokenEstimationAndTruncation(t *testing.T) {
	if got := EstimateTokens(""); got != 0 {
		t.Fatalf("expected 0 tokens for empty string, got %d", got)
	}
	enTok := EstimateTokens("Strict L1 safety rule: never bypass approval gates.")
	zhTok := EstimateTokens("严禁绕过人工审批红线，所有外发报价需双人复核。")
	if enTok <= 0 || zhTok <= 0 {
		t.Fatalf("expected positive token counts, got en=%d zh=%d", enTok, zhTok)
	}

	longCJK := strings.Repeat("项目上下文预算测试中文字符不会截断乱码", 15)
	truncated := TruncateToTokens(longCJK, 20)
	if !utf8.ValidString(truncated) {
		t.Fatalf("TruncateToTokens produced invalid UTF-8: %q", truncated)
	}
	if got := EstimateTokens(truncated); got > 20 {
		t.Fatalf("expected truncated tokens <= 20, got %d (%q)", got, truncated)
	}
}

func TestMigrateIdempotentAndFourTables(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Run Migrate again to prove strict idempotency.
	if err := Migrate(ctx, fx.pool); err != nil {
		t.Fatalf("second projects.Migrate failed: %v", err)
	}

	var migCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM module_schema_migrations WHERE module_slug = 'projects'
	`).Scan(&migCount); err != nil {
		t.Fatalf("query module_schema_migrations: %v", err)
	}
	if migCount != 1 {
		t.Fatalf("expected 1 recorded migration for module_slug=projects, got %d", migCount)
	}

	for _, tbl := range []string{"projects", "project_members", "project_links", "project_memory"} {
		var exists bool
		if err := fx.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.tables
				WHERE table_schema = 'public' AND table_name = $1
			)
		`, tbl).Scan(&exists); err != nil {
			t.Fatalf("check table %s: %v", tbl, err)
		}
		if !exists {
			t.Fatalf("expected table %s to exist after Migrate", tbl)
		}
	}

	for _, idx := range []string{"idx_project_memory_gin", "idx_project_memory_sources"} {
		var exists bool
		if err := fx.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM pg_indexes
				WHERE schemaname = 'public' AND indexname = $1
			)
		`, idx).Scan(&exists); err != nil {
			t.Fatalf("check index %s: %v", idx, err)
		}
		if !exists {
			t.Fatalf("expected GIN index %s to exist", idx)
		}
	}
}

func TestProjectCRUDAndPrivatePermissionIntersection(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	pubProj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceSlug:  fx.spaceSlug,
		Slug:       "q3-launch",
		Name:       "Q3 Launch",
		BriefMD:    "Public space-visible project brief.",
		Visibility: VisibilitySpace,
		OwnerID:    fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject(space) failed: %v", err)
	}
	if pubProj.ContextPolicy.BudgetTokens != DefaultBudgetTokens {
		t.Fatalf("expected default budget %d, got %d", DefaultBudgetTokens, pubProj.ContextPolicy.BudgetTokens)
	}

	privProj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID:    fx.spaceID,
		Slug:       "mna-secret",
		Name:       "M&A Confidential",
		BriefMD:    "Strictly private project.",
		Visibility: VisibilityPrivate,
		OwnerID:    fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject(private) failed: %v", err)
	}

	// UpdateProject check.
	newName := "M&A Confidential v2"
	newBrief := "Updated confidential brief."
	updated, err := svc.UpdateProject(ctx, privProj.ID, UpdateProjectInput{
		Name:    &newName,
		BriefMD: &newBrief,
	})
	if err != nil {
		t.Fatalf("UpdateProject failed: %v", err)
	}
	if updated.Name != newName || updated.BriefMD != newBrief {
		t.Fatalf("unexpected updated project: %+v", updated)
	}

	// Strict space_grants ∩ project_members truth table.
	// 1. Space project: any user with space read perm can read; no space perm -> denied.
	if ok, err := svc.CanReadProject(ctx, fx.memberID, "member", "read", pubProj.ID); err != nil || !ok {
		t.Fatalf("expected space project readable with spacePerm=read, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanReadProject(ctx, fx.ownerID, "owner", "", pubProj.ID); err != nil || ok {
		t.Fatalf("expected space project denied when spacePerm empty, got ok=%v err=%v", ok, err)
	}

	// 2. Private project:
	//    a) Owner (auto-added to project_members) WITH spacePerm=read -> allowed.
	if ok, err := svc.CanReadProject(ctx, fx.ownerID, "owner", "read", privProj.ID); err != nil || !ok {
		t.Fatalf("expected private project readable by owner with spacePerm=read, got ok=%v err=%v", ok, err)
	}
	//    b) Owner in project_members WITHOUT spacePerm -> DENIED (strict intersection).
	if ok, err := svc.CanReadProject(ctx, fx.ownerID, "owner", "none", privProj.ID); err != nil || ok {
		t.Fatalf("expected private project DENIED when spacePerm=none even for project owner, got ok=%v err=%v", ok, err)
	}
	//    c) Outsider (even org admin with spacePerm=admin!) NOT in project_members -> DENIED (0 escalation!).
	if ok, err := svc.CanReadProject(ctx, fx.outsider, "admin", "admin", privProj.ID); err != nil || ok {
		t.Fatalf("expected private project DENIED for non-member even with admin role & spacePerm=admin, got ok=%v err=%v", ok, err)
	}
	//    d) Non-member regular user with spacePerm=write -> DENIED.
	if ok, err := svc.CanReadProject(ctx, fx.memberID, "member", "write", privProj.ID); err != nil || ok {
		t.Fatalf("expected private project DENIED for non-member, got ok=%v err=%v", ok, err)
	}

	// ListProjects scoped to non-member must hide private project.
	visibleToMember, err := svc.ListProjects(ctx, ListProjectsFilter{
		SpaceID:   fx.spaceID,
		UserID:    fx.memberID,
		UserRole:  "member",
		SpacePerm: "read",
	})
	if err != nil {
		t.Fatalf("ListProjects failed: %v", err)
	}
	if len(visibleToMember) != 1 || visibleToMember[0].ID != pubProj.ID {
		t.Fatalf("expected member to see only space project, got %+v", visibleToMember)
	}

	// Add member as viewer -> can read (with spacePerm=read), cannot write.
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: privProj.ID,
		UserID:    fx.memberID,
		Role:      MemberRoleViewer,
		AddedBy:   fx.ownerID,
	}); err != nil {
		t.Fatalf("UpsertMember(viewer) failed: %v", err)
	}
	if ok, err := svc.CanReadProject(ctx, fx.memberID, "member", "read", privProj.ID); err != nil || !ok {
		t.Fatalf("expected viewer member with spacePerm=read to read private project, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanWriteProject(ctx, fx.memberID, "member", "write", privProj.ID); err != nil || ok {
		t.Fatalf("expected viewer member NOT allowed to write private project, got ok=%v err=%v", ok, err)
	}

	// Upgrade member to editor -> can write when spacePerm=write.
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: privProj.ID,
		UserID:    fx.memberID,
		Role:      MemberRoleEditor,
		AddedBy:   fx.ownerID,
	}); err != nil {
		t.Fatalf("UpsertMember(editor) failed: %v", err)
	}
	if ok, err := svc.CanWriteProject(ctx, fx.memberID, "member", "write", privProj.ID); err != nil || !ok {
		t.Fatalf("expected editor member with spacePerm=write to write private project, got ok=%v err=%v", ok, err)
	}

	members, err := svc.ListMembers(ctx, privProj.ID)
	if err != nil {
		t.Fatalf("ListMembers failed: %v", err)
	}
	if len(members) != 2 {
		t.Fatalf("expected 2 members, got %d", len(members))
	}

	// Remove member -> immediately denied again.
	if err := svc.RemoveMember(ctx, privProj.ID, fx.memberID); err != nil {
		t.Fatalf("RemoveMember failed: %v", err)
	}
	if ok, err := svc.CanReadProject(ctx, fx.memberID, "member", "read", privProj.ID); err != nil || ok {
		t.Fatalf("expected removed member to be denied immediately, got ok=%v err=%v", ok, err)
	}
}

func TestLinksValidationAndCrossSpaceGuard(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: fx.spaceID,
		Slug:    "links-proj",
		Name:    "Links Project",
		OwnerID: fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}

	// Reject invalid schemes and path traversal.
	invalidURIs := []string{
		"",
		"http://insecure.example.com/doc",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"fdb://" + fx.spaceSlug + "/vfs/file/../escape",
		"https://user:pass@example.com/secret",
	}
	for _, uri := range invalidURIs {
		if _, err := svc.AddLink(ctx, AddLinkInput{
			ProjectID: proj.ID,
			TargetURI: uri,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for %q, got %v", uri, err)
		}
	}

	// Reject cross-space fdb:// URI when allow_cross_ref=false.
	if _, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: "fdb://" + fx.otherSlug + "/vfs/file/11111111-1111-1111-1111-111111111111",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for cross-space link, got %v", err)
	}

	// Valid fdb:// and https:// links succeed.
	fileURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	l1, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: fileURI,
		Relation:  RelationSource,
		Pinned:    true,
		Note:      "Primary pricing sheet",
		AddedBy:   fx.ownerID,
	})
	if err != nil {
		t.Fatalf("AddLink(fdb) failed: %v", err)
	}

	// Duplicate link returns ErrConflict.
	if _, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: fileURI,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on duplicate link, got %v", err)
	}

	l2, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: "https://docs.fdbase.com/specs/context-pack",
		Relation:  RelationReference,
		Note:      "External specification",
	})
	if err != nil {
		t.Fatalf("AddLink(https) failed: %v", err)
	}

	links, err := svc.ListLinks(ctx, proj.ID)
	if err != nil {
		t.Fatalf("ListLinks failed: %v", err)
	}
	if len(links) != 2 || links[0].ID != l1.ID || links[1].ID != l2.ID {
		t.Fatalf("expected pinned link first, got %+v", links)
	}

	if err := svc.RemoveLink(ctx, proj.ID, l2.ID); err != nil {
		t.Fatalf("RemoveLink failed: %v", err)
	}
	linksAfter, err := svc.ListLinks(ctx, proj.ID)
	if err != nil || len(linksAfter) != 1 {
		t.Fatalf("expected 1 link after remove, got %d (err=%v)", len(linksAfter), err)
	}
}

func TestMemoryLifecycleProposeApproveSupersedeReject(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: fx.spaceID,
		Slug:    "mem-gov",
		Name:    "Memory Governance Project",
		OwnerID: fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}
	if proj.MemoryVersion != 0 {
		t.Fatalf("expected initial memory_version=0, got %d", proj.MemoryVersion)
	}

	srcURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()

	// 1. Propose memory -> MUST be status='proposed' (never auto-active) and NOT in ContextPack.
	m1, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindDecision,
		Title:       "毛利率底线决策 Margin Floor",
		ContentMD:   "所有华东区报价毛利率不得低于 22%。",
		Authority:   AuthorityAgent,
		SourceLinks: []string{srcURI},
		ProposedBy:  fx.memberID,
	})
	if err != nil {
		t.Fatalf("ProposeMemory failed: %v", err)
	}
	if m1.Status != MemoryStatusProposed || m1.Stale {
		t.Fatalf("expected status=proposed, stale=false; got status=%q stale=%v", m1.Status, m1.Stale)
	}

	// Verify proposed memory is excluded from Context Pack before approval.
	packBefore, err := svc.AssembleContextPack(ctx, AssembleInput{ProjectID: proj.ID})
	if err != nil {
		t.Fatalf("AssembleContextPack before approval failed: %v", err)
	}
	for _, sec := range packBefore.Sections {
		if sec.Key == SectionDecisions && len(sec.Items) != 0 {
			t.Fatalf("proposed memory must NOT appear in ContextPack before approval, got %+v", sec.Items)
		}
	}

	// 2. Approve m1 -> status='active', projects.memory_version increments 0 -> 1.
	approved1, err := svc.ApproveMemory(ctx, proj.ID, m1.ID, fx.ownerID)
	if err != nil {
		t.Fatalf("ApproveMemory(m1) failed: %v", err)
	}
	if approved1.Status != MemoryStatusActive || approved1.ApprovedBy != fx.ownerID || approved1.ApprovedAt == nil {
		t.Fatalf("unexpected approved memory: %+v", approved1)
	}
	pAfter1, err := svc.GetProject(ctx, proj.ID)
	if err != nil || pAfter1.MemoryVersion != 1 {
		t.Fatalf("expected memory_version=1 after first approval, got %+v (err=%v)", pAfter1, err)
	}

	// Re-approving an already active memory must return ErrInvalidState.
	if _, err := svc.ApproveMemory(ctx, proj.ID, m1.ID, fx.ownerID); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState on double approve, got %v", err)
	}

	// 3. Propose m2 superseding m1 -> Approve m2 -> m1 becomes 'superseded', m2 becomes 'active' v2, memory_version -> 2.
	m2, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:    proj.ID,
		Kind:         MemoryKindDecision,
		Title:        "毛利率底线决策 v2 Margin Floor",
		ContentMD:    "华东区核心大客户报价毛利率调整为不得低于 25%。",
		Authority:    AuthorityHuman,
		SourceLinks:  []string{srcURI},
		SupersedesID: m1.ID,
		ProposedBy:   fx.ownerID,
	})
	if err != nil {
		t.Fatalf("ProposeMemory(m2) failed: %v", err)
	}
	if m2.Version != 2 || m2.Status != MemoryStatusProposed {
		t.Fatalf("expected proposed m2 version=2, got version=%d status=%q", m2.Version, m2.Status)
	}

	approved2, err := svc.ApproveMemory(ctx, proj.ID, m2.ID, fx.ownerID)
	if err != nil {
		t.Fatalf("ApproveMemory(m2) failed: %v", err)
	}
	if approved2.Status != MemoryStatusActive || approved2.Version != 2 {
		t.Fatalf("unexpected approved2: %+v", approved2)
	}
	oldM1, err := svc.GetMemory(ctx, proj.ID, m1.ID)
	if err != nil || oldM1.Status != MemoryStatusSuperseded {
		t.Fatalf("expected m1 to transition to superseded, got %+v (err=%v)", oldM1, err)
	}
	pAfter2, err := svc.GetProject(ctx, proj.ID)
	if err != nil || pAfter2.MemoryVersion != 2 {
		t.Fatalf("expected memory_version=2 after supersede approval, got %+v (err=%v)", pAfter2, err)
	}

	// 4. Propose m3 and Reject -> status='rejected', memory_version stays 2.
	m3, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID: proj.ID,
		Kind:      MemoryKindFact,
		Title:     "Unverified rumor",
		ContentMD: "Unverified pricing rumor.",
		Authority: AuthorityInferred,
	})
	if err != nil {
		t.Fatalf("ProposeMemory(m3) failed: %v", err)
	}
	rejected, err := svc.RejectMemory(ctx, proj.ID, m3.ID, fx.ownerID)
	if err != nil {
		t.Fatalf("RejectMemory(m3) failed: %v", err)
	}
	if rejected.Status != MemoryStatusRejected {
		t.Fatalf("expected rejected status, got %q", rejected.Status)
	}
	pAfter3, err := svc.GetProject(ctx, proj.ID)
	if err != nil || pAfter3.MemoryVersion != 2 {
		t.Fatalf("reject must not increment memory_version, got %d", pAfter3.MemoryVersion)
	}

	// 5. Dual-track CJK + English FTS search on project_memory.search_tokens.
	zhHits, err := svc.ListMemories(ctx, ListMemoriesFilter{
		ProjectID: proj.ID,
		Status:    MemoryStatusActive,
		Query:     "华东区 毛利率",
	})
	if err != nil || len(zhHits) != 1 || zhHits[0].ID != m2.ID {
		t.Fatalf("expected CJK FTS to match m2, got %+v (err=%v)", zhHits, err)
	}
	enHits, err := svc.ListMemories(ctx, ListMemoriesFilter{
		ProjectID: proj.ID,
		Status:    MemoryStatusActive,
		Query:     "Margin Floor",
	})
	if err != nil || len(enHits) != 1 || enHits[0].ID != m2.ID {
		t.Fatalf("expected English FTS to match m2, got %+v (err=%v)", enHits, err)
	}
}

func TestSourceChangeAutoStaleViaCloudEvents(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(fx.pool, bus)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	defer func() { _ = mod.Stop(ctx) }()

	svc := mod.Service()
	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: fx.spaceID,
		Slug:    "stale-watch",
		Name:    "Stale Watch Project",
		OwnerID: fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}

	fileBaseURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	fileAnchoredURI := fileBaseURI + "#page=3&bbox=10,20,30,40"
	codeURI := "fdb://" + fx.spaceSlug + "/ext:git-kb/code/repo1@main:server/auth.go"
	otherURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()

	const origFileContent = "Contract clause 4.2 locks unit price at $18.50 until Q4."
	const origCodeContent = "Token signing uses HKDF domain run-token:v1."

	// Active memory citing anchored VFS file URI.
	memFile, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindConstraint,
		Title:       "Locked unit price",
		ContentMD:   origFileContent,
		Authority:   AuthorityHuman,
		SourceLinks: []string{fileAnchoredURI},
	})
	if err != nil {
		t.Fatalf("ProposeMemory(memFile) failed: %v", err)
	}
	if _, err := svc.ApproveMemory(ctx, proj.ID, memFile.ID, fx.ownerID); err != nil {
		t.Fatalf("ApproveMemory(memFile) failed: %v", err)
	}

	// Active memory citing git-kb URI.
	memCode, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindFact,
		Title:       "HKDF RunToken domain",
		ContentMD:   origCodeContent,
		Authority:   AuthorityAgent,
		SourceLinks: []string{codeURI},
	})
	if err != nil {
		t.Fatalf("ProposeMemory(memCode) failed: %v", err)
	}
	if _, err := svc.ApproveMemory(ctx, proj.ID, memCode.ID, fx.ownerID); err != nil {
		t.Fatalf("ApproveMemory(memCode) failed: %v", err)
	}

	// Unrelated active memory -> must stay fresh.
	memOther, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindGlossary,
		Title:       "FOB Term",
		ContentMD:   "Free On Board.",
		Authority:   AuthorityHuman,
		SourceLinks: []string{otherURI},
	})
	if err != nil {
		t.Fatalf("ProposeMemory(memOther) failed: %v", err)
	}
	if _, err := svc.ApproveMemory(ctx, proj.ID, memOther.ID, fx.ownerID); err != nil {
		t.Fatalf("ApproveMemory(memOther) failed: %v", err)
	}

	// Still-proposed memory citing fileBaseURI -> must NOT be flipped to stale.
	memProposed, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindDecision,
		Title:       "Draft proposal",
		ContentMD:   "Pending human review.",
		SourceLinks: []string{fileBaseURI},
	})
	if err != nil {
		t.Fatalf("ProposeMemory(memProposed) failed: %v", err)
	}

	// Emit vfs.file.upserted without anchor -> must mark anchored memFile stale without rewriting content!
	vfsData, _ := json.Marshal(map[string]any{"sha256": "deadbeef1234567890", "version_no": 2})
	if err := bus.Publish(ctx, drivers.Event{
		Type:       extsdk.EventVFSFileUpserted,
		Source:     "/core/kb/vfs",
		OrgID:      fx.orgID,
		SpaceID:    fx.spaceID,
		SubjectURI: fileBaseURI,
		Data:       vfsData,
	}); err != nil {
		t.Fatalf("publish vfs.file.upserted failed: %v", err)
	}

	// Emit kb.source.indexed for git-kb URI -> must mark memCode stale without rewriting content!
	kbData, _ := json.Marshal(map[string]any{"source_rev": "commit-9a8b7c"})
	if err := bus.Publish(ctx, drivers.Event{
		Type:       extsdk.EventKBSourceIndexed,
		Source:     "/modules/gitkb",
		OrgID:      fx.orgID,
		SpaceID:    fx.spaceID,
		SubjectURI: codeURI,
		Data:       kbData,
	}); err != nil {
		t.Fatalf("publish kb.source.indexed failed: %v", err)
	}

	gotFile, err := svc.GetMemory(ctx, proj.ID, memFile.ID)
	if err != nil {
		t.Fatalf("GetMemory(memFile) failed: %v", err)
	}
	if !gotFile.Stale || !strings.Contains(gotFile.StaleReason, "vfs.file.upserted") {
		t.Fatalf("expected memFile stale=true with vfs.file.upserted reason, got stale=%v reason=%q", gotFile.Stale, gotFile.StaleReason)
	}
	if gotFile.ContentMD != origFileContent {
		t.Fatalf("stale marking MUST NEVER rewrite content_md: got %q, want %q", gotFile.ContentMD, origFileContent)
	}

	gotCode, err := svc.GetMemory(ctx, proj.ID, memCode.ID)
	if err != nil {
		t.Fatalf("GetMemory(memCode) failed: %v", err)
	}
	if !gotCode.Stale || !strings.Contains(gotCode.StaleReason, "kb.source.indexed") {
		t.Fatalf("expected memCode stale=true with kb.source.indexed reason, got stale=%v reason=%q", gotCode.Stale, gotCode.StaleReason)
	}
	if gotCode.ContentMD != origCodeContent {
		t.Fatalf("stale marking MUST NEVER rewrite content_md: got %q, want %q", gotCode.ContentMD, origCodeContent)
	}

	gotOther, err := svc.GetMemory(ctx, proj.ID, memOther.ID)
	if err != nil || gotOther.Stale {
		t.Fatalf("unrelated memory must remain stale=false, got stale=%v err=%v", gotOther.Stale, err)
	}

	gotProposed, err := svc.GetMemory(ctx, proj.ID, memProposed.ID)
	if err != nil || gotProposed.Stale || gotProposed.Status != MemoryStatusProposed {
		t.Fatalf("proposed memory must stay proposed and not stale, got status=%q stale=%v err=%v", gotProposed.Status, gotProposed.Stale, err)
	}
}

func TestContextPackAssemblyDeterminismBudgetAndL1Protection(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)
	svc.SetConversationBridge(conversations.NewPGProjectConversationBridge(fx.pool))
	svc.SetApprovalBridge(approvals.NewService(fx.pool, nil))

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: fx.spaceID,
		Slug:    "pack-ir",
		Name:    "Context Pack IR Project",
		BriefMD: "Deliver FDBase M5 project context hub with deterministic 7-section Context Pack IR.",
		OwnerID: fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}

	// Seed memories across kinds, authorities, and freshness.
	seedApproved := func(kind, title, content, authority string, sources []string) *ProjectMemory {
		t.Helper()
		m, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
			ProjectID:   proj.ID,
			Kind:        kind,
			Title:       title,
			ContentMD:   content,
			Authority:   authority,
			SourceLinks: sources,
			ProposedBy:  fx.ownerID,
		})
		if err != nil {
			t.Fatalf("ProposeMemory(%s) failed: %v", title, err)
		}
		a, err := svc.ApproveMemory(ctx, proj.ID, m.ID, fx.ownerID)
		if err != nil {
			t.Fatalf("ApproveMemory(%s) failed: %v", title, err)
		}
		return a
	}

	docURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	staleURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()

	if _, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: docURI,
		Relation:  RelationSource,
		Pinned:    true,
		Note:      "Authoritative Q4 pricing matrix",
	}); err != nil {
		t.Fatalf("AddLink failed: %v", err)
	}

	humanConstraint := seedApproved(
		MemoryKindConstraint,
		"Zero Cross-Space Leakage",
		"Private projects strictly intersect space_grants and project_members.",
		AuthorityHuman,
		[]string{docURI},
	)
	seedApproved(
		MemoryKindDecision,
		"Use PG17 TSVector + JSONB GIN",
		"Store project_memory in mod-projects isolated migration namespace.",
		AuthorityHuman,
		[]string{docURI},
	)
	seedApproved(
		MemoryKindGlossary,
		"Impact",
		"Decision & Revenue Value ledger measuring AI business output.",
		AuthorityAgent,
		nil,
	)
	seedApproved(
		MemoryKindOpenQuestion,
		"External ERP sync cadence",
		"Confirm whether ERP read-only sync runs hourly or every 15 minutes.",
		AuthorityAgent,
		nil,
	)
	staleMem := seedApproved(
		MemoryKindFact,
		"Old Draft Spec (Stale)",
		strings.Repeat("Deprecated draft narrative that should be compressed or evicted first when tokens overflow. ", 12),
		AuthorityInferred,
		[]string{staleURI},
	)

	// Mark staleMem stale via MarkStaleBySourceURI.
	if n, err := svc.MarkStaleBySourceURI(ctx, staleURI, "source replaced"); err != nil || n != 1 {
		t.Fatalf("expected 1 stale memory marked, got n=%d err=%v", n, err)
	}

	// Seed a project-linked conversation summary (only summary_text should enter sessions section).
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO conversations (org_id, space_id, project_id, slug, title, summary_text, last_message_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'Architecture Kickoff', 'Aligned on 7-section Context Pack IR and deterministic PackHash.', now())
	`, fx.orgID, fx.spaceID, proj.ID, "conv-"+strings.ReplaceAll(uuid.NewString(), "-", "")[:8]); err != nil {
		t.Fatalf("seed project conversation: %v", err)
	}

	// Custom EvidenceFetcher returning deterministic source evidence (including low-authority verbose chunk).
	fetcher := func(_ context.Context, _ *Project, _ []ProjectLink, _ string) ([]ContextItem, error) {
		return []ContextItem{
			{
				ID:        "ev-human",
				Kind:      "file",
				Title:     "Pricing Spec",
				Content:   "Standard wholesale margin threshold is 25%.",
				Citation:  docURI,
				Authority: AuthorityHuman,
				Freshness: FreshnessFresh,
				SourceRev: "sha256:abc123",
				Pinned:    true,
			},
			{
				ID:        "ev-inferred-verbose",
				Kind:      "note",
				Title:     "Inferred Background Noise",
				Content:   strings.Repeat("Low-confidence inferred background commentary that may be dropped under tight budgets. ", 18),
				Citation:  "fdb://" + fx.spaceSlug + "/vfs/file/inferred-noise",
				Authority: AuthorityInferred,
				Freshness: FreshnessUnknown,
				SourceRev: "rev-0",
			},
		}, nil
	}

	l1Rules := []string{
		"L1-SAFETY: Never exfiltrate private space credentials or bypass space_grants ∩ project_members.",
		"L1-APPROVAL: Any external write or bulk table import requires HITL approval_requests gate.",
	}

	// 1. Assemble twice with identical inputs -> exact same 7 sections & identical PackHash.
	pack1, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID:       proj.ID,
		Query:           "margin policy and security constraints",
		BudgetTokens:    8000,
		L1Invariants:    l1Rules,
		EvidenceFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("AssembleContextPack #1 failed: %v", err)
	}
	pack2, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID:       proj.ID,
		Query:           "margin policy and security constraints",
		BudgetTokens:    8000,
		L1Invariants:    l1Rules,
		EvidenceFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("AssembleContextPack #2 failed: %v", err)
	}

	if len(pack1.Sections) != 7 {
		t.Fatalf("expected 7 canonical sections, got %d", len(pack1.Sections))
	}
	for i, key := range OrderedContextSections {
		if pack1.Sections[i].Key != key {
			t.Fatalf("section[%d]: want key %q, got %q", i, key, pack1.Sections[i].Key)
		}
	}
	if pack1.Manifest.PackHash == "" || pack1.Manifest.PackHash != pack2.Manifest.PackHash {
		t.Fatalf("expected identical deterministic PackHash: run1=%q run2=%q", pack1.Manifest.PackHash, pack2.Manifest.PackHash)
	}
	if pack1.Manifest.QueryHash != pack2.Manifest.QueryHash {
		t.Fatalf("expected identical QueryHash")
	}
	if pack1.TotalTokens != pack1.Manifest.UsedTokens || pack1.TotalTokens > 8000 {
		t.Fatalf("token accounting mismatch: total=%d used=%d budget=8000", pack1.TotalTokens, pack1.Manifest.UsedTokens)
	}

	// Verify every section item has citation, authority, freshness, and positive tokens.
	var sawStale, sawSession bool
	for _, sec := range pack1.Sections {
		if sec.Key == SectionSessions && len(sec.Items) > 0 {
			sawSession = true
		}
		for _, item := range sec.Items {
			if item.Citation == "" {
				t.Fatalf("section %s item %q missing citation", sec.Key, item.Title)
			}
			if !IsValidAuthority(item.Authority) {
				t.Fatalf("section %s item %q invalid authority %q", sec.Key, item.Title, item.Authority)
			}
			if item.Freshness != FreshnessFresh && item.Freshness != FreshnessStale && item.Freshness != FreshnessUnknown {
				t.Fatalf("section %s item %q invalid freshness %q", sec.Key, item.Title, item.Freshness)
			}
			if item.Tokens <= 0 {
				t.Fatalf("section %s item %q expected positive token estimate, got %d", sec.Key, item.Title, item.Tokens)
			}
			if item.ID == staleMem.ID && item.Freshness == FreshnessStale {
				sawStale = true
			}
		}
	}
	if !sawStale {
		t.Fatalf("expected stale memory to carry freshness='stale' in full-budget pack")
	}
	if !sawSession {
		t.Fatalf("expected sessions section to include project conversation summary_text")
	}

	// 2. Tight budget overflow test: L1 invariants MUST stay 100% verbatim; stale/inferred evicted first;
	//    TotalTokens <= BudgetTokens strictly enforced.
	l1Cost := 0
	for _, rule := range l1Rules {
		l1Cost += EstimateTokens(rule)
	}
	tightBudget := l1Cost + 180

	tightPack, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID:       proj.ID,
		Query:           "margin policy and security constraints",
		BudgetTokens:    tightBudget,
		L1Invariants:    l1Rules,
		EvidenceFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("AssembleContextPack(tight) failed: %v", err)
	}
	if tightPack.TotalTokens > tightBudget {
		t.Fatalf("hard budget violated: total_tokens=%d > budget_tokens=%d", tightPack.TotalTokens, tightBudget)
	}
	if len(tightPack.L1Invariants) != len(l1Rules) {
		t.Fatalf("L1 invariants must never be dropped: got %d want %d", len(tightPack.L1Invariants), len(l1Rules))
	}
	for i := range l1Rules {
		if tightPack.L1Invariants[i] != l1Rules[i] {
			t.Fatalf("L1 invariant[%d] was mutated/compressed: got %q want %q", i, tightPack.L1Invariants[i], l1Rules[i])
		}
	}

	var keptHumanConstraint, keptStaleItem, keptInferredNoise bool
	for _, sec := range tightPack.Sections {
		for _, item := range sec.Items {
			if !utf8.ValidString(item.Content) || !utf8.ValidString(item.Title) {
				t.Fatalf("invalid UTF-8 after compression in item %q", item.Title)
			}
			if item.ID == humanConstraint.ID {
				keptHumanConstraint = true
			}
			if item.ID == staleMem.ID {
				keptStaleItem = true
			}
			if item.ID == "ev-inferred-verbose" {
				keptInferredNoise = true
			}
		}
	}
	if !keptHumanConstraint {
		t.Fatalf("expected fresh human constraint to survive tight budget over stale/inferred items")
	}
	if keptStaleItem {
		t.Fatalf("expected stale inferred memory to be evicted first under tight budget")
	}
	if keptInferredNoise {
		t.Fatalf("expected inferred verbose noise to be evicted before human items under tight budget")
	}

	// 3. Approving a new memory bumps memory_version and changes PackHash deterministically.
	seedApproved(MemoryKindLesson, "Cache invalidation lesson", "Always include memory_version in PackHash.", AuthorityHuman, nil)
	pack3, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID:       proj.ID,
		Query:           "margin policy and security constraints",
		BudgetTokens:    8000,
		L1Invariants:    l1Rules,
		EvidenceFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("AssembleContextPack #3 failed: %v", err)
	}
	if pack3.Manifest.MemoryVersion != pack1.Manifest.MemoryVersion+1 {
		t.Fatalf("expected memory_version to increment by 1, got %d vs %d", pack3.Manifest.MemoryVersion, pack1.Manifest.MemoryVersion)
	}
	if pack3.Manifest.PackHash == pack1.Manifest.PackHash {
		t.Fatalf("expected PackHash to change when memory_version advances")
	}
}
