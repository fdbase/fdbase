package projects

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubChunkIndex struct {
	contracts.ChunkIndexStore
	records   []contracts.ChunkRecord
	lastURIs  []string
	lastSpace string
	returnErr error
}

func (s *stubChunkIndex) ListByURIs(_ context.Context, spaceID string, uris []string, _ int) ([]contracts.ChunkRecord, error) {
	s.lastSpace = spaceID
	s.lastURIs = append([]string(nil), uris...)
	if s.returnErr != nil {
		return nil, s.returnErr
	}
	return s.records, nil
}

// TestIsolatedBrickTestKernelLifecycleAndSpaceInUseGuard characterizes mod-projects running on
// a bare Layer 1+2 TestKernel (zero Layer 3 sibling tables: no space_files, no conversations).
func TestIsolatedBrickTestKernelLifecycleAndSpaceInUseGuard(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// EmbeddedMigrations must expose at least the initial projects migration.
	migFiles := EmbeddedMigrations()
	if len(migFiles) == 0 || migFiles[0] != "0001_mod_projects.sql" {
		t.Fatalf("expected embedded migrations starting with 0001_mod_projects.sql, got %v", migFiles)
	}

	// Nil Module defensive guards.
	var nilMod *Module
	if nilMod.Service() != nil {
		t.Fatal("expected nil Service() on nil Module")
	}
	if err := nilMod.Init(ctx, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nilMod.Init, got %v", err)
	}
	if err := nilMod.Start(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nilMod.Start, got %v", err)
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("expected nil on nilMod.Stop, got %v", err)
	}
	if hs := nilMod.Health(ctx); hs.Healthy || hs.State != "unhealthy" {
		t.Fatalf("expected unhealthy on nilMod.Health, got %+v", hs)
	}
	if err := nilMod.OnEvent(ctx, nil); err != nil {
		t.Fatalf("expected nil on nilMod.OnEvent, got %v", err)
	}
	nilMod.SetMigrationPool(tk.Pool) // must not panic

	// Nil Service defensive guards.
	var nilSvc *Service
	nilSvc.SetChunkIndex(nil)
	if nilSvc.resolveChunkIndex() != nil {
		t.Fatal("expected nil resolveChunkIndex on nil Service")
	}
	if has, err := nilSvc.HasSpaceProjects(ctx, uuid.NewString()); err != nil || has {
		t.Fatalf("expected false,nil for nil Service.HasSpaceProjects, got has=%v err=%v", has, err)
	}

	// Lifecycle with skip_migrate, SetMigrationPool, direct_pool cfg, double Start, Health, Stop.
	mod := NewModule(tk.Pool, tk.EventBus)
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init(skip_migrate=true) failed: %v", err)
	}
	if err := mod.Init(ctx, map[string]any{"direct_pool": tk.Pool}); err != nil {
		t.Fatalf("Init(direct_pool) failed: %v", err)
	}
	mod.SetMigrationPool(tk.Pool)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init(SetMigrationPool) failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start #1 failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start #2 (idempotent) failed: %v", err)
	}
	if hs := mod.Health(ctx); !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected ready health, got %+v", hs)
	}
	t.Cleanup(func() { _ = mod.Stop(ctx) })

	svc := mod.Service()
	if has, err := svc.HasSpaceProjects(ctx, "   "); err != nil || has {
		t.Fatalf("expected false,nil for blank spaceID, got has=%v err=%v", has, err)
	}

	// Wire Scope-bound SpaceInUseGuard & SpaceDeleteHook onto TestKernel PostgresStore.
	unregGuard := tk.Store.RegisterSpaceInUseGuard("projects", svc.HasSpaceProjects)
	t.Cleanup(unregGuard)
	unregHook := tk.Store.RegisterSpaceDeleteHook("projects.veto", func(hCtx context.Context, spaceID, _ string) error {
		inUse, hErr := svc.HasSpaceProjects(hCtx, spaceID)
		if hErr != nil {
			return hErr
		}
		if inUse {
			return storage.ErrConflict
		}
		return nil
	})
	t.Cleanup(unregHook)

	if guards := tk.Store.RegisteredSpaceInUseGuards(); len(guards) != 1 || guards[0] != "projects" {
		t.Fatalf("expected RegisteredSpaceInUseGuards=[projects], got %v", guards)
	}

	spEmpty := tk.CreateSpace(t, "tk-proj-empty", "Empty Space")
	spBusy := tk.CreateSpace(t, "tk-proj-busy", "Busy Space")

	// Empty space has no projects and can be deleted cleanly via Layer 1 API.
	if has, err := svc.HasSpaceProjects(ctx, spEmpty.ID); err != nil || has {
		t.Fatalf("expected empty space HasSpaceProjects=false, got has=%v err=%v", has, err)
	}
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+spEmpty.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete empty space expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Create a project in spBusy -> HasSpaceProjects=true and SpaceDeleteHook MUST veto deletion!
	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:      tk.Org.ID,
		SpaceID:    spBusy.ID,
		Name:       "Isolated Brick Project",
		BriefMD:    "Runs on bare TestKernel without sibling L3 tables.",
		Visibility: VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject failed: %v", err)
	}
	if has, err := svc.HasSpaceProjects(ctx, spBusy.ID); err != nil || !has {
		t.Fatalf("expected busy space HasSpaceProjects=true, got has=%v err=%v", has, err)
	}
	if err := tk.Store.DeleteSpace(ctx, spBusy.ID, tk.Org.ID); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("expected storage.ErrConflict veto on space with project, got %v", err)
	}
	respVeto, rawVeto := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+spBusy.Slug, nil)
	if respVeto.StatusCode != http.StatusConflict {
		t.Fatalf("expected HTTP 409 veto deleting space with project, got %d: %s", respVeto.StatusCode, rawVeto)
	}

	// Context Pack on bare TestKernel (no conversations / no space_files tables) must degrade gracefully.
	pack, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID: proj.ID,
		Query:     "isolated brick",
	})
	if err != nil {
		t.Fatalf("AssembleContextPack on bare TestKernel failed: %v", err)
	}
	if len(pack.Sections) != 7 || pack.Manifest.PackHash == "" {
		t.Fatalf("expected 7 sections and non-empty PackHash, got sections=%d hash=%q", len(pack.Sections), pack.Manifest.PackHash)
	}

	// Deleting the project clears the guard so space deletion succeeds.
	if err := svc.DeleteProject(ctx, tk.Org.ID, proj.ID); err != nil {
		t.Fatalf("DeleteProject failed: %v", err)
	}
	if has, err := svc.HasSpaceProjects(ctx, spBusy.ID); err != nil || has {
		t.Fatalf("expected HasSpaceProjects=false after project delete, got has=%v err=%v", has, err)
	}
	respDel, rawDel := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+spBusy.Slug, nil)
	if respDel.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting space after project removal, got %d: %s", respDel.StatusCode, rawDel)
	}
}

func TestProjectCRUDFiltersUpdateVisibilityAndDelete(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	svc := NewService(tk.Pool, tk.EventBus)
	sp := tk.CreateSpace(t, "crud-space", "CRUD Space")

	// Track deleted event.
	var deletedEvents []string
	sub, err := tk.EventBus.Subscribe("ext.projects.project.deleted", func(_ context.Context, evt drivers.Event) {
		deletedEvents = append(deletedEvents, evt.SubjectURI)
	})
	if err != nil {
		t.Fatalf("subscribe deleted event: %v", err)
	}
	t.Cleanup(sub.Unsubscribe)

	// resolveSpace & CreateProject validation errors.
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: sp.ID, Name: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for blank name, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{Name: "No Space"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for missing space, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: "not-a-uuid", Name: "Bad ID"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad space_id, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: uuid.NewString(), Name: "Missing Space"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space_id, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: sp.ID, SpaceSlug: "wrong-slug", Name: "Mismatch"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for space_id/slug mismatch, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{OrgID: uuid.NewString(), SpaceID: sp.ID, Name: "Wrong Org"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for wrong org_id, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{OrgID: "bad-org", SpaceSlug: sp.Slug, Name: "Bad Org"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org_id, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{OrgID: tk.Org.ID, SpaceSlug: "no-such-slug", Name: "Missing"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing org+slug, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceSlug: "no-such-slug", Name: "Missing"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing bare slug, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: sp.ID, Slug: "INVALID SLUG!!", Name: "Bad Slug"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid slug, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: sp.ID, Name: "Bad Vis", Visibility: "world"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid visibility, got %v", err)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{SpaceID: sp.ID, Name: "Bad Owner", OwnerID: "not-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid owner_id, got %v", err)
	}

	// Auto-slug from CJK-only name -> "project-<hex>", and custom ContextPolicy normalization.
	customPolicy := &ContextPolicy{
		BudgetTokens: -10,
		RecencyDays:  0,
		Sections:     map[string]float64{SectionBrief: 0.2},
	}
	pCJK, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:         tk.Org.ID,
		SpaceSlug:     sp.Slug,
		Name:          "华东大客户专项",
		BriefMD:       "中文项目简介",
		ContextPolicy: customPolicy,
	})
	if err != nil {
		t.Fatalf("CreateProject(CJK auto-slug) failed: %v", err)
	}
	if !strings.HasPrefix(pCJK.Slug, "project-") {
		t.Fatalf("expected generated slug with prefix project-, got %q", pCJK.Slug)
	}
	if pCJK.ContextPolicy.BudgetTokens != DefaultBudgetTokens || pCJK.ContextPolicy.RecencyDays != DefaultRecencyDays || pCJK.ContextPolicy.Sections[SectionBrief] != 0.2 {
		t.Fatalf("unexpected normalized policy: %+v", pCJK.ContextPolicy)
	}

	// Auto-slug from ASCII name + duplicate slug conflict.
	pASCII, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: sp.ID,
		Name:    "Q4 Revenue Launch!",
		BriefMD: "Launch brief",
		OwnerID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject(ASCII auto-slug) failed: %v", err)
	}
	if pASCII.Slug != "q4-revenue-launch" {
		t.Fatalf("expected slug q4-revenue-launch, got %q", pASCII.Slug)
	}
	if _, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: sp.ID,
		Slug:    pASCII.Slug,
		Name:    "Duplicate",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on duplicate slug, got %v", err)
	}

	// GetProject & GetProjectBySlug (by space UUID and space slug + error branches).
	if _, err := svc.GetProject(ctx, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad GetProject id, got %v", err)
	}
	if _, err := svc.GetProject(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on missing GetProject id, got %v", err)
	}
	if _, err := svc.GetProjectBySlug(ctx, sp.ID, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty slug, got %v", err)
	}
	if _, err := svc.GetProjectBySlug(ctx, "missing-space", pASCII.Slug); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space, got %v", err)
	}
	if _, err := svc.GetProjectBySlug(ctx, sp.ID, "no-such-project"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project slug, got %v", err)
	}
	gotByID, err := svc.GetProjectBySlug(ctx, sp.ID, pASCII.Slug)
	if err != nil || gotByID.ID != pASCII.ID {
		t.Fatalf("GetProjectBySlug(spaceID) mismatch: got %+v err=%v", gotByID, err)
	}
	gotBySlug, err := svc.GetProjectBySlug(ctx, sp.Slug, pASCII.Slug)
	if err != nil || gotBySlug.ID != pASCII.ID {
		t.Fatalf("GetProjectBySlug(spaceSlug) mismatch: got %+v err=%v", gotBySlug, err)
	}

	// UpdateProject: validation + switching space -> private with 0 existing owners auto-seeds ActorID as owner!
	emptyName := "  "
	badStatus := "deleted"
	badVis := "public"
	if _, err := svc.UpdateProject(ctx, "bad", UpdateProjectInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad projectID, got %v", err)
	}
	if _, err := svc.UpdateProject(ctx, uuid.NewString(), UpdateProjectInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if _, err := svc.UpdateProject(ctx, pCJK.ID, UpdateProjectInput{Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for blank name, got %v", err)
	}
	if _, err := svc.UpdateProject(ctx, pCJK.ID, UpdateProjectInput{Status: &badStatus}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad status, got %v", err)
	}
	if _, err := svc.UpdateProject(ctx, pCJK.ID, UpdateProjectInput{Visibility: &badVis}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad visibility, got %v", err)
	}

	// pCJK was created with OwnerID="" so it has 0 members. Flip to private with ActorID=Owner -> auto-seeds owner!
	paused := StatusPaused
	priv := VisibilityPrivate
	newPol := &ContextPolicy{BudgetTokens: 16000, RecencyDays: 30}
	updatedCJK, err := svc.UpdateProject(ctx, pCJK.ID, UpdateProjectInput{
		Status:        &paused,
		Visibility:    &priv,
		ContextPolicy: newPol,
		ActorID:       tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("UpdateProject(space->private) failed: %v", err)
	}
	if updatedCJK.Status != StatusPaused || updatedCJK.Visibility != VisibilityPrivate || updatedCJK.ContextPolicy.BudgetTokens != 16000 {
		t.Fatalf("unexpected updated project: %+v", updatedCJK)
	}
	members, err := svc.ListMembers(ctx, pCJK.ID)
	if err != nil || len(members) != 1 || members[0].UserID != tk.Owner.User.ID || members[0].Role != MemberRoleOwner {
		t.Fatalf("expected ActorID auto-seeded as private project owner, got %+v (err=%v)", members, err)
	}

	// ListProjects full filter matrix.
	if items, err := svc.ListProjects(ctx, ListProjectsFilter{SpaceSlug: "nonexistent-space"}); err != nil || len(items) != 0 {
		t.Fatalf("expected empty list for nonexistent space slug, got %d err=%v", len(items), err)
	}
	if items, err := svc.ListProjects(ctx, ListProjectsFilter{UserID: tk.Owner.User.ID, SpacePerm: "none"}); err != nil || len(items) != 0 {
		t.Fatalf("expected empty list for spacePerm=none, got %d err=%v", len(items), err)
	}
	if items, err := svc.ListProjects(ctx, ListProjectsFilter{UserID: tk.Owner.User.ID, UserRole: "alien", SpacePerm: "read"}); err != nil || len(items) != 0 {
		t.Fatalf("expected empty list for unrecognized userRole, got %d err=%v", len(items), err)
	}
	if _, err := svc.ListProjects(ctx, ListProjectsFilter{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org_id, got %v", err)
	}
	if _, err := svc.ListProjects(ctx, ListProjectsFilter{SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad space_id, got %v", err)
	}
	if _, err := svc.ListProjects(ctx, ListProjectsFilter{Status: "nope"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad status, got %v", err)
	}
	if _, err := svc.ListProjects(ctx, ListProjectsFilter{Visibility: "nope"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad visibility, got %v", err)
	}
	// Non-UUID UserID sees only space-visible projects.
	nonUUIDList, err := svc.ListProjects(ctx, ListProjectsFilter{
		OrgID:     tk.Org.ID,
		SpaceSlug: sp.Slug,
		UserID:    "external-non-uuid",
		UserRole:  "member",
		SpacePerm: "read",
	})
	if err != nil || len(nonUUIDList) != 1 || nonUUIDList[0].ID != pASCII.ID {
		t.Fatalf("expected only space project for non-uuid user, got %+v err=%v", nonUUIDList, err)
	}
	// Query + status + visibility filter.
	filtered, err := svc.ListProjects(ctx, ListProjectsFilter{
		OrgID:      tk.Org.ID,
		SpaceID:    sp.ID,
		Status:     StatusPaused,
		Visibility: VisibilityPrivate,
		Query:      "华东",
		UserID:     tk.Owner.User.ID,
		UserRole:   "owner",
		SpacePerm:  "admin",
	})
	if err != nil || len(filtered) != 1 || filtered[0].ID != pCJK.ID {
		t.Fatalf("expected pCJK via combined filters, got %+v err=%v", filtered, err)
	}

	// DeleteProject validation + cross-org forbidden + success + event emission.
	if err := svc.DeleteProject(ctx, tk.Org.ID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad projectID, got %v", err)
	}
	if err := svc.DeleteProject(ctx, "bad-org", pCJK.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad orgID, got %v", err)
	}
	if err := svc.DeleteProject(ctx, uuid.NewString(), pCJK.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for wrong orgID, got %v", err)
	}
	if err := svc.DeleteProject(ctx, tk.Org.ID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if err := svc.DeleteProject(ctx, "", pCJK.ID); err != nil {
		t.Fatalf("DeleteProject(empty orgID) failed: %v", err)
	}
	if len(deletedEvents) != 1 {
		t.Fatalf("expected 1 project.deleted event, got %v", deletedEvents)
	}
}

func TestMembersCanManageAndLastOwnerProtection(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	svc := NewService(tk.Pool, nil)

	sp := tk.CreateSpace(t, "acl-space", "ACL Space")
	editor := tk.CreateUser(t, "proj_ed", "proj_ed@testkernel.local", "MemberPass!2026", "member")
	viewer := tk.CreateUser(t, "proj_vw", "proj_vw@testkernel.local", "MemberPass!2026", "member")

	// Seed a second org & user to verify cross-org member rejection.
	var otherOrgID, otherUserID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('other-org-acl', 'Other Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'other_u', 'other_u@test.local', 'Other User', 'member', 'active')
		RETURNING id::text
	`, otherOrgID).Scan(&otherUserID); err != nil {
		t.Fatalf("seed other user: %v", err)
	}

	privProj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID:    sp.ID,
		Slug:       "priv-acl",
		Name:       "Private ACL",
		Visibility: VisibilityPrivate,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject(private): %v", err)
	}
	spaceProj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID:    sp.ID,
		Slug:       "space-acl",
		Name:       "Space ACL",
		Visibility: VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject(space): %v", err)
	}

	// UpsertMember error paths.
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: "bad", UserID: editor.User.ID}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad project_id, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad user_id, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: editor.User.ID, Role: "superadmin"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad role, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: editor.User.ID, AddedBy: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad added_by, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: uuid.NewString(), UserID: editor.User.ID}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: uuid.NewString()}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing user, got %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: otherUserID, Role: MemberRoleViewer}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for cross-org user, got %v", err)
	}

	// Default role on empty Role string is viewer.
	mDef, err := svc.UpsertMember(ctx, UpsertMemberInput{ProjectID: privProj.ID, UserID: viewer.User.ID})
	if err != nil || mDef.Role != MemberRoleViewer {
		t.Fatalf("expected default role viewer, got %+v err=%v", mDef, err)
	}

	// Last-owner demotion & removal guards on private project.
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: privProj.ID,
		UserID:    tk.Owner.User.ID,
		Role:      MemberRoleEditor,
	}); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState demoting last owner of private project, got %v", err)
	}
	if err := svc.RemoveMember(ctx, privProj.ID, tk.Owner.User.ID); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState removing last owner of private project, got %v", err)
	}

	// Add editor as second owner -> now demoting/removing original owner is allowed; then restore.
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: privProj.ID,
		UserID:    editor.User.ID,
		Role:      MemberRoleOwner,
		AddedBy:   tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("UpsertMember(second owner): %v", err)
	}
	if _, err := svc.UpsertMember(ctx, UpsertMemberInput{
		ProjectID: privProj.ID,
		UserID:    editor.User.ID,
		Role:      MemberRoleEditor,
	}); err != nil {
		t.Fatalf("demote second owner failed: %v", err)
	}

	// RemoveMember / RemoveMemberInOrg / ListMembers validation.
	if err := svc.RemoveMember(ctx, "bad", viewer.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad project_id, got %v", err)
	}
	if err := svc.RemoveMember(ctx, privProj.ID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad user_id, got %v", err)
	}
	if err := svc.RemoveMember(ctx, uuid.NewString(), viewer.User.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if err := svc.RemoveMember(ctx, privProj.ID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing member, got %v", err)
	}
	if err := svc.RemoveMemberInOrg(ctx, "bad-org", privProj.ID, viewer.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org_id, got %v", err)
	}
	if err := svc.RemoveMemberInOrg(ctx, otherOrgID, privProj.ID, viewer.User.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for wrong org, got %v", err)
	}
	if err := svc.RemoveMemberInOrg(ctx, tk.Org.ID, privProj.ID, viewer.User.ID); err != nil {
		t.Fatalf("RemoveMemberInOrg failed: %v", err)
	}
	if _, err := svc.ListMembers(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListMembers bad id, got %v", err)
	}

	// Full CanReadProject / CanWriteProject / CanManageProject truth table.
	if _, err := svc.CanReadProject(ctx, tk.Owner.User.ID, "owner", "read", "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.CanReadProject(ctx, tk.Owner.User.ID, "owner", "read", uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if ok, err := svc.CanReadProject(ctx, tk.Owner.User.ID, "unknown-role", "read", spaceProj.ID); err != nil || ok {
		t.Fatalf("expected false for unknown role, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanReadProject(ctx, "not-a-uuid", "member", "read", privProj.ID); err != nil || ok {
		t.Fatalf("expected false for non-uuid private read, got ok=%v err=%v", ok, err)
	}

	if _, err := svc.CanWriteProject(ctx, tk.Owner.User.ID, "owner", "write", "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.CanWriteProject(ctx, tk.Owner.User.ID, "owner", "write", uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if ok, err := svc.CanWriteProject(ctx, editor.User.ID, "member", "read", spaceProj.ID); err != nil || ok {
		t.Fatalf("expected false writing with read spacePerm, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanWriteProject(ctx, editor.User.ID, "member", "write", spaceProj.ID); err != nil || !ok {
		t.Fatalf("expected true writing space project with write perm, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanWriteProject(ctx, "not-a-uuid", "member", "write", privProj.ID); err != nil || ok {
		t.Fatalf("expected false for non-uuid private write, got ok=%v err=%v", ok, err)
	}

	// CanManageProject exhaustive cases.
	if _, err := svc.CanManageProject(ctx, tk.Owner.User.ID, "owner", "admin", "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.CanManageProject(ctx, tk.Owner.User.ID, "owner", "admin", uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if ok, err := svc.CanManageProject(ctx, tk.Owner.User.ID, "owner", "read", privProj.ID); err != nil || ok {
		t.Fatalf("expected false managing with read-only spacePerm, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanManageProject(ctx, tk.Owner.User.ID, "owner", "write", privProj.ID); err != nil || !ok {
		t.Fatalf("expected private project owner with write spacePerm to manage, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanManageProject(ctx, editor.User.ID, "admin", "admin", privProj.ID); err != nil || ok {
		t.Fatalf("expected private project editor (even with admin role) NOT allowed to manage, got ok=%v err=%v", ok, err)
	}
	// Space project: owner_id, spacePerm=admin, org admin/owner -> allowed; regular member with write -> denied.
	if ok, err := svc.CanManageProject(ctx, tk.Owner.User.ID, "member", "write", spaceProj.ID); err != nil || !ok {
		t.Fatalf("expected space project owner_id to manage, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanManageProject(ctx, editor.User.ID, "member", "admin", spaceProj.ID); err != nil || !ok {
		t.Fatalf("expected spacePerm=admin to manage space project, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanManageProject(ctx, editor.User.ID, "admin", "write", spaceProj.ID); err != nil || !ok {
		t.Fatalf("expected org admin with write perm to manage space project, got ok=%v err=%v", ok, err)
	}
	if ok, err := svc.CanManageProject(ctx, editor.User.ID, "member", "write", spaceProj.ID); err != nil || ok {
		t.Fatalf("expected plain member with write perm NOT allowed to manage space project, got ok=%v err=%v", ok, err)
	}
}

func TestLinksUpdateAndMemoryArchiveGovernance(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	svc := NewService(tk.Pool, tk.EventBus)

	sp := tk.CreateSpace(t, "links-mem-space", "Links & Memory Space")
	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: sp.ID,
		Slug:    "lm-proj",
		Name:    "Links & Memory",
		OwnerID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// Enable allow_cross_ref=true on space and verify cross-space link is permitted.
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET allow_cross_ref = true WHERE id = $1::uuid`, sp.ID); err != nil {
		t.Fatalf("enable allow_cross_ref: %v", err)
	}
	negW := float32(-0.5)
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: "bad", TargetURI: "https://example.com"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad project_id, got %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: "https://example.com", Relation: "invalid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid relation, got %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: "https://example.com", Weight: &negW}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for negative weight, got %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: "https://example.com", AddedBy: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad added_by, got %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: uuid.NewString(), TargetURI: "https://example.com"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}

	w15 := float32(1.5)
	link, err := svc.AddLink(ctx, AddLinkInput{
		ProjectID: proj.ID,
		TargetURI: "fdb://other-space/vfs/file/" + uuid.NewString(),
		Relation:  RelationSource,
		Pinned:    false,
		Weight:    &w15,
		Note:      "Cross-ref allowed",
		AddedBy:   tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("AddLink(cross-ref allowed) failed: %v", err)
	}

	// UpdateLink: validation + full field patch.
	if _, err := svc.UpdateLink(ctx, UpdateLinkInput{ProjectID: "bad", LinkID: link.ID}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad project_id, got %v", err)
	}
	if _, err := svc.UpdateLink(ctx, UpdateLinkInput{ProjectID: proj.ID, LinkID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad link_id, got %v", err)
	}
	if _, err := svc.UpdateLink(ctx, UpdateLinkInput{ProjectID: proj.ID, LinkID: uuid.NewString()}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing link, got %v", err)
	}
	badRel := "bogus"
	if _, err := svc.UpdateLink(ctx, UpdateLinkInput{ProjectID: proj.ID, LinkID: link.ID, Relation: &badRel}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad relation, got %v", err)
	}
	if _, err := svc.UpdateLink(ctx, UpdateLinkInput{ProjectID: proj.ID, LinkID: link.ID, Weight: &negW}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for negative weight, got %v", err)
	}

	newRel := RelationDecision
	pinned := true
	w2 := float32(2.5)
	newNote := "Promoted to decision"
	updatedLink, err := svc.UpdateLink(ctx, UpdateLinkInput{
		ProjectID: proj.ID,
		LinkID:    link.ID,
		Relation:  &newRel,
		Pinned:    &pinned,
		Weight:    &w2,
		Note:      &newNote,
	})
	if err != nil {
		t.Fatalf("UpdateLink failed: %v", err)
	}
	if updatedLink.Relation != RelationDecision || !updatedLink.Pinned || updatedLink.Weight != 2.5 || updatedLink.Note != newNote {
		t.Fatalf("unexpected updatedLink: %+v", updatedLink)
	}

	if err := svc.RemoveLink(ctx, "bad", link.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if err := svc.RemoveLink(ctx, proj.ID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if err := svc.RemoveLink(ctx, proj.ID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if _, err := svc.ListLinks(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}

	// Memory governance: ProposeMemory edge validations, ArchiveMemory (proposed & active), GetMemoryByID, ListMemories filters.
	badConf := float32(1.5)
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: "bad", Title: "T", ContentMD: "C"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad kind, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "", ContentMD: "C"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for blank title, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for blank content, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", Authority: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad authority, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", Confidence: &badConf}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad confidence, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", SourceLinks: []string{"ftp://bad"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad source link, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", ProposedBy: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad proposed_by, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: uuid.NewString(), Kind: MemoryKindFact, Title: "T", ContentMD: "C"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", SupersedesID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad supersedes_id, got %v", err)
	}
	if _, err := svc.ProposeMemory(ctx, ProposeMemoryInput{ProjectID: proj.ID, Kind: MemoryKindFact, Title: "T", ContentMD: "C", SupersedesID: uuid.NewString()}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing supersedes_id, got %v", err)
	}

	// Propose m1 (to archive while proposed -> memory_version unchanged) and m2 (approve then archive -> memory_version increments).
	conf := float32(0.85)
	futureExp := time.Now().UTC().Add(24 * time.Hour)
	m1, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindStakeholder,
		Title:       "Stakeholder A",
		ContentMD:   "VP Finance",
		Confidence:  &conf,
		SourceLinks: []string{"https://example.com/a", "  ", "https://example.com/a"},
		ExpiresAt:   &futureExp,
	})
	if err != nil {
		t.Fatalf("ProposeMemory(m1): %v", err)
	}
	if len(m1.SourceLinks) != 1 || m1.ExpiresAt == nil {
		t.Fatalf("expected deduplicated source links & expires_at, got %+v", m1)
	}

	// GetMemoryByID & GetMemory checks.
	if _, err := svc.GetMemoryByID(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.GetMemoryByID(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	gotByID, err := svc.GetMemoryByID(ctx, m1.ID)
	if err != nil || gotByID.ID != m1.ID {
		t.Fatalf("GetMemoryByID failed: %+v err=%v", gotByID, err)
	}
	if _, err := svc.GetMemory(ctx, "bad", m1.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.GetMemory(ctx, proj.ID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.GetMemory(ctx, proj.ID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}

	// Archive proposed m1: status -> archived, memory_version stays 0.
	arch1, err := svc.ArchiveMemory(ctx, proj.ID, m1.ID, tk.Owner.User.ID)
	if err != nil || arch1.Status != MemoryStatusArchived {
		t.Fatalf("ArchiveMemory(proposed) failed: %+v err=%v", arch1, err)
	}
	pCheck, _ := svc.GetProject(ctx, proj.ID)
	if pCheck.MemoryVersion != 0 {
		t.Fatalf("archiving proposed memory must not bump memory_version, got %d", pCheck.MemoryVersion)
	}
	// Archiving already archived -> ErrInvalidState.
	if _, err := svc.ArchiveMemory(ctx, proj.ID, m1.ID, tk.Owner.User.ID); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState re-archiving memory, got %v", err)
	}
	// ArchiveMemory validation errors.
	if _, err := svc.ArchiveMemory(ctx, "bad", m1.ID, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ArchiveMemory(ctx, proj.ID, "bad", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ArchiveMemory(ctx, proj.ID, m1.ID, "bad-actor"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ArchiveMemory(ctx, uuid.NewString(), m1.ID, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing project, got %v", err)
	}
	if _, err := svc.ArchiveMemory(ctx, proj.ID, uuid.NewString(), ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing memory, got %v", err)
	}

	// Propose, approve, then archive active memory -> memory_version bumps 0 -> 1 -> 2.
	m2, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID: proj.ID,
		Kind:      MemoryKindDecision,
		Title:     "Active to Archive",
		ContentMD: "Will be archived after activation.",
	})
	if err != nil {
		t.Fatalf("ProposeMemory(m2): %v", err)
	}
	if _, err := svc.ApproveMemory(ctx, proj.ID, m2.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("ApproveMemory(m2): %v", err)
	}
	// Rejecting active memory -> ErrInvalidState.
	if _, err := svc.RejectMemory(ctx, proj.ID, m2.ID, tk.Owner.User.ID); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState rejecting active memory, got %v", err)
	}
	if _, err := svc.ArchiveMemory(ctx, proj.ID, m2.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("ArchiveMemory(active m2): %v", err)
	}
	pCheck2, _ := svc.GetProject(ctx, proj.ID)
	if pCheck2.MemoryVersion != 2 {
		t.Fatalf("expected memory_version=2 after approve+archive active, got %d", pCheck2.MemoryVersion)
	}

	// ListMemories filter validation & StaleOnly.
	if _, err := svc.ListMemories(ctx, ListMemoriesFilter{ProjectID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ListMemories(ctx, ListMemoriesFilter{ProjectID: proj.ID, Status: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ListMemories(ctx, ListMemoriesFilter{ProjectID: proj.ID, Kind: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput, got %v", err)
	}
	archivedList, err := svc.ListMemories(ctx, ListMemoriesFilter{ProjectID: proj.ID, Status: MemoryStatusArchived, Kind: MemoryKindDecision, StaleOnly: false})
	if err != nil || len(archivedList) != 1 || archivedList[0].ID != m2.ID {
		t.Fatalf("expected 1 archived decision, got %+v err=%v", archivedList, err)
	}
	staleEmpty, err := svc.ListMemories(ctx, ListMemoriesFilter{ProjectID: proj.ID, StaleOnly: true})
	if err != nil || len(staleEmpty) != 0 {
		t.Fatalf("expected 0 stale memories, got %+v err=%v", staleEmpty, err)
	}
}

// TestContextPackCrossTableJoinsWhiteBoxMemoryAndMoveEvents pins ALL current cross-table joins
// (space_files, conversations, approval_requests) and white-box .fdbase/MEMORY.md URI handling
// BEFORE Issue #8 decouples them into ResolverRegistry.
func TestContextPackCrossTableJoinsWhiteBoxMemoryAndMoveEvents(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}

	// Seed minimal space_files & conversations schemas inside this isolated temp PG17 DB
	// so we can deterministically characterize the cross-table joins before Issue #8!
	if _, err := tk.Pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS space_files (
			id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			rel_path TEXT NOT NULL,
			deleted_at TIMESTAMPTZ
		);
		CREATE TABLE IF NOT EXISTS conversations (
			id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			project_id UUID,
			slug TEXT NOT NULL,
			title TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			summary_text TEXT NOT NULL DEFAULT '',
			memory_version INT NOT NULL DEFAULT 1,
			last_message_at TIMESTAMPTZ,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		);
	`); err != nil {
		t.Fatalf("seed sibling tables in isolated temp DB: %v", err)
	}

	svc := NewService(tk.Pool, tk.EventBus)
	svc.SetVFSBridge(kb.NewPGProjectVFSBridge(tk.Pool))
	svc.SetConversationBridge(conversations.NewPGProjectConversationBridge(tk.Pool))
	svc.SetApprovalBridge(approvals.NewService(tk.Pool, nil))
	sp := tk.CreateSpace(t, "ctx-join-space", "Context Join Space")

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		SpaceID: sp.ID,
		Slug:    "join-pin",
		Name:    "Context Pack Cross-Table Pin",
		BriefMD: "Pins space_files, conversations, approval_requests, and .fdbase/MEMORY.md.",
		OwnerID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// 1. Seed space_files rows including .fdbase/MEMORY.md and a space-containing path.
	memFileID := uuid.NewString()
	docFileID := uuid.NewString()
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO space_files (id, space_id, rel_path) VALUES
			($1::uuid, $3::uuid, '.fdbase/MEMORY.md'),
			($2::uuid, $3::uuid, 'docs/Q4 Pricing Spec.md')
	`, memFileID, docFileID, sp.ID); err != nil {
		t.Fatalf("seed space_files: %v", err)
	}

	// Mount path-based links (raw .fdbase/MEMORY.md + URL-encoded path with anchor + task link).
	wbURI := "fdb://" + sp.Slug + "/vfs/file/.fdbase/MEMORY.md"
	docEncURI := "fdb://" + sp.Slug + "/vfs/file/docs/Q4%20Pricing%20Spec.md#sec=2"
	taskURI := "fdb://" + sp.Slug + "/ext:tasks/item/T-42"
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: wbURI, Relation: RelationSource, Pinned: true}); err != nil {
		t.Fatalf("AddLink(MEMORY.md): %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: docEncURI, Relation: RelationReference}); err != nil {
		t.Fatalf("AddLink(Q4 Pricing Spec): %v", err)
	}
	if _, err := svc.AddLink(ctx, AddLinkInput{ProjectID: proj.ID, TargetURI: taskURI, Relation: RelationTask, Pinned: true, Note: ""}); err != nil {
		t.Fatalf("AddLink(task): %v", err)
	}

	// Attach stub ChunkIndexStore keyed by canonical UUID URIs (verifying space_files path -> UUID resolution!).
	chunkStub := &stubChunkIndex{
		records: []contracts.ChunkRecord{
			{
				SourceURI:   "fdb://" + sp.Slug + "/vfs/file/" + memFileID,
				SourceRev:   "sha256:wb-mem-rev1",
				HeadingPath: "White-Box Memory > Invariants",
				Content:     "All Q4 enterprise quotes require dual approval.",
			},
			{
				SourceURI:   "fdb://" + sp.Slug + "/vfs/file/" + docFileID,
				SourceRev:   "sha256:pricing-rev3",
				HeadingPath: "Pricing Matrix",
				Content:     "Tier-1 floor margin is 25%.",
			},
		},
	}
	svc.SetChunkIndex(chunkStub)

	// 2. Seed conversations: 1 active recent, 1 archived (must be excluded), 1 stale >90d (must be excluded).
	convID := uuid.NewString()
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO conversations (id, org_id, space_id, project_id, slug, title, status, summary_text, memory_version, last_message_at)
		VALUES
			($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'c-active', 'Weekly Sync', 'active', 'Decided to keep PG17.', 3, now()),
			(gen_random_uuid(), $2::uuid, $3::uuid, $4::uuid, 'c-archived', 'Old Archived', 'archived', 'Must not appear', 1, now()),
			(gen_random_uuid(), $2::uuid, $3::uuid, $4::uuid, 'c-ancient', 'Last Year', 'active', 'Too old', 1, now() - interval '120 days')
	`, convID, tk.Org.ID, sp.ID, proj.ID); err != nil {
		t.Fatalf("seed conversations: %v", err)
	}

	// 3. Seed approval_requests: 1 pending via conversation_id, 1 pending via payload->>'project_id' (empty summary fallback), 1 approved (excluded).
	apvByConvID := uuid.NewString()
	apvByPayloadID := uuid.NewString()
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO approval_requests (id, org_id, space_id, conversation_id, kind, status, payload, context_summary)
		VALUES
			($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'tool_call', 'pending', '{}'::jsonb, '{"summary":"Approve external webhook"}'::jsonb),
			($2::uuid, $3::uuid, $4::uuid, NULL, 'memory_write', 'pending', jsonb_build_object('project_id', $6::text), '{}'::jsonb),
			(gen_random_uuid(), $3::uuid, $4::uuid, NULL, 'tool_call', 'approved', jsonb_build_object('project_id', $6::text), '{"summary":"Already done"}'::jsonb)
	`, apvByConvID, apvByPayloadID, tk.Org.ID, sp.ID, convID, proj.ID); err != nil {
		t.Fatalf("seed approval_requests: %v", err)
	}

	// Assemble Context Pack and verify every cross-table join pin!
	pack, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID: proj.ID,
		Query:     "pricing & approvals",
	})
	if err != nil {
		t.Fatalf("AssembleContextPack failed: %v", err)
	}

	secByKey := make(map[string]ContextSection, len(pack.Sections))
	for _, s := range pack.Sections {
		secByKey[s.Key] = s
	}

	// Sources section must contain BOTH resolved chunks via space_files path->UUID bridge!
	sourcesSec := secByKey[SectionSources]
	if len(sourcesSec.Items) != 2 {
		t.Fatalf("expected 2 source items resolved via space_files+ChunkIndex, got %+v", sourcesSec.Items)
	}
	foundWB, foundDoc := false, false
	for _, it := range sourcesSec.Items {
		if it.Citation == wbURI && it.SourceRev == "sha256:wb-mem-rev1" && it.Freshness == FreshnessFresh && strings.Contains(it.Content, "White-Box Memory > Invariants") {
			foundWB = true
		}
		if it.Citation == docEncURI && it.SourceRev == "sha256:pricing-rev3" && it.Freshness == FreshnessFresh && strings.Contains(it.Content, "Tier-1 floor margin") {
			foundDoc = true
		}
	}
	if !foundWB || !foundDoc {
		t.Fatalf("expected white-box MEMORY.md & URL-encoded doc resolved from space_files+ChunkIndex, got %+v", sourcesSec.Items)
	}

	// Sessions section must contain ONLY the active recent conversation summary!
	sessionsSec := secByKey[SectionSessions]
	if len(sessionsSec.Items) != 1 || sessionsSec.Items[0].ID != convID || sessionsSec.Items[0].SourceRev != "conv-v3" {
		t.Fatalf("expected exactly 1 active recent session summary, got %+v", sessionsSec.Items)
	}

	// Tasks section must contain the task link + 2 pending approvals (1 via conv_id, 1 via payload project_id with fallback text).
	tasksSec := secByKey[SectionTasks]
	if len(tasksSec.Items) != 3 {
		t.Fatalf("expected 3 task items (1 task_link + 2 pending approvals), got %+v", tasksSec.Items)
	}
	var sawConvApv, sawPayloadApv, sawTaskLink bool
	for _, it := range tasksSec.Items {
		switch it.ID {
		case apvByConvID:
			sawConvApv = strings.Contains(it.Content, "Approve external webhook") && it.Pinned
		case apvByPayloadID:
			sawPayloadApv = it.Content == "Pending memory_write approval" && it.Pinned
		default:
			if it.Kind == "task_link" && it.Citation == taskURI && it.Content == taskURI {
				sawTaskLink = true
			}
		}
	}
	if !sawConvApv || !sawPayloadApv || !sawTaskLink {
		t.Fatalf("tasks section missing expected entries: convApv=%v payloadApv=%v taskLink=%v items=%+v", sawConvApv, sawPayloadApv, sawTaskLink, tasksSec.Items)
	}

	// EvidenceFetcher error must propagate.
	if _, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID: proj.ID,
		EvidenceFetcher: func(context.Context, *Project, []ProjectLink, string) ([]ContextItem, error) {
			return nil, errors.New("boom")
		},
	}); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("expected EvidenceFetcher error to propagate, got %v", err)
	}

	// 4. Test vfs.file.moved & vfs.entry.moved path URI rewriting on BOTH project_links & project_memory.source_links!
	memDoc, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        MemoryKindDecision,
		Title:       "Pricing doc link",
		ContentMD:   "See Q4 Pricing Spec.",
		SourceLinks: []string{docEncURI, wbURI},
	})
	if err != nil {
		t.Fatalf("ProposeMemory(memDoc): %v", err)
	}
	if _, err := svc.ApproveMemory(ctx, proj.ID, memDoc.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("ApproveMemory(memDoc): %v", err)
	}

	// Emit vfs.file.moved renaming docs/Q4 Pricing Spec.md -> archive/Q4 Final Spec.md.
	moveData, _ := json.Marshal(map[string]any{
		"space_slug": sp.Slug,
		"old_path":   "docs/Q4 Pricing Spec.md",
		"new_path":   "archive/Q4 Final Spec.md",
	})
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type: "vfs.file.moved",
		Data: moveData,
	}); err != nil {
		t.Fatalf("HandleDomainEvent(vfs.file.moved): %v", err)
	}

	wantNewEncURI := "fdb://" + sp.Slug + "/vfs/file/archive/Q4%20Final%20Spec.md#sec=2"
	linksAfterMove, err := svc.ListLinks(ctx, proj.ID)
	if err != nil {
		t.Fatalf("ListLinks after move: %v", err)
	}
	foundMovedLink := false
	for _, l := range linksAfterMove {
		if l.TargetURI == wantNewEncURI {
			foundMovedLink = true
		}
	}
	if !foundMovedLink {
		t.Fatalf("expected moved link rewritten to %q, got %+v", wantNewEncURI, linksAfterMove)
	}
	memAfterMove, err := svc.GetMemory(ctx, proj.ID, memDoc.ID)
	if err != nil {
		t.Fatalf("GetMemory after move: %v", err)
	}
	if len(memAfterMove.SourceLinks) == 0 || memAfterMove.SourceLinks[0] != wantNewEncURI {
		t.Fatalf("expected memory source_links[0] rewritten to %q, got %+v", wantNewEncURI, memAfterMove.SourceLinks)
	}

	// 5. Emit vfs.entry.moved WITHOUT old_path -> fallback marks active memories stale via space_files UUID lookup!
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type:       "vfs.entry.moved",
		SubjectURI: "fdb://" + sp.Slug + "/vfs/file/" + memFileID,
		Data:       []byte(`{"version_no":4}`),
	}); err != nil {
		t.Fatalf("HandleDomainEvent(vfs.entry.moved fallback): %v", err)
	}
	memAfterStale, err := svc.GetMemory(ctx, proj.ID, memDoc.ID)
	if err != nil || !memAfterStale.Stale || !strings.Contains(memAfterStale.StaleReason, "rev=v4") {
		t.Fatalf("expected memDoc marked stale via space_files UUID->rel_path lookup with rev=v4, got stale=%v reason=%q err=%v", memAfterStale.Stale, memAfterStale.StaleReason, err)
	}

	// 6. Verify graceful nil-bridge degradation & ResolverRegistry fallback when sibling bridges are detached.
	svc.SetVFSBridge(nil)
	svc.SetConversationBridge(nil)
	svc.SetApprovalBridge(nil)
	if svc.HasVFSBridge() || svc.HasConversationBridge() || svc.HasApprovalBridge() {
		t.Fatal("expected all bridges detached after nil reset")
	}
	nilPack, err := svc.AssembleContextPack(ctx, AssembleInput{ProjectID: proj.ID, Query: "degraded"})
	if err != nil || len(nilPack.Sections) != 7 {
		t.Fatalf("AssembleContextPack with nil sibling bridges must degrade gracefully, got pack=%+v err=%v", nilPack, err)
	}
	rr := extruntime.NewResolverRegistry()
	rr.Register("ext-vfs", []string{"vfs"}, stubVFSResolver{fileIDByRel: map[string]string{".fdbase/MEMORY.md": memFileID}, relByFileID: map[string]string{memFileID: ".fdbase/MEMORY.md"}})
	svc.SetResolverRegistry(rr)
	rrPack, err := svc.AssembleContextPack(ctx, AssembleInput{ProjectID: proj.ID, Query: "resolver fallback"})
	if err != nil {
		t.Fatalf("AssembleContextPack with ResolverRegistry fallback failed: %v", err)
	}
	foundViaRR := false
	for _, sec := range rrPack.Sections {
		if sec.Key == SectionSources {
			for _, it := range sec.Items {
				if it.Citation == wbURI && it.SourceRev == "sha256:wb-mem-rev1" {
					foundViaRR = true
				}
			}
		}
	}
	if !foundViaRR {
		t.Fatalf("expected .fdbase/MEMORY.md resolved via ResolverRegistry fallback when ProjectVFSBridge is nil")
	}

	// Unknown event type & nil event are clean no-ops.
	if err := svc.HandleDomainEvent(ctx, nil); err != nil {
		t.Fatalf("nil event: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: "unknown.event"}); err != nil {
		t.Fatalf("unknown event: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: "vfs.file.deleted"}); err != nil {
		t.Fatalf("deleted event without URIs: %v", err)
	}
}

type stubVFSResolver struct {
	fileIDByRel map[string]string
	relByFileID map[string]string
}

func (s stubVFSResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "vfs" && uri.Kind == "file"
}

func (s stubVFSResolver) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if fid, ok := s.fileIDByRel[uri.ResourceID]; ok {
		return &extsdk.ResolvedResource{URI: uri.Format(), Metadata: map[string]any{"file_id": fid, "rel_path": uri.ResourceID}}, nil
	}
	if rp, ok := s.relByFileID[uri.ResourceID]; ok {
		return &extsdk.ResolvedResource{URI: uri.Format(), Metadata: map[string]any{"file_id": uri.ResourceID, "rel_path": rp}}, nil
	}
	return nil, nil
}

func TestContextPackUnitHelpersAndEdgeCases(t *testing.T) {
	// TruncateToTokens edge cases: <=0, empty, already fits, maxTokens<=2, ellipsis truncation.
	if got := TruncateToTokens("hello", 0); got != "" {
		t.Fatalf("expected empty for maxTokens=0, got %q", got)
	}
	if got := TruncateToTokens("", 10); got != "" {
		t.Fatalf("expected empty for empty text, got %q", got)
	}
	if got := TruncateToTokens("hi", 10); got != "hi" {
		t.Fatalf("expected unchanged 'hi', got %q", got)
	}
	if got := TruncateToTokens("abcdefg", 2); got == "" || EstimateTokens(got) > 2 || !utf8.ValidString(got) {
		t.Fatalf("unexpected maxTokens=2 truncation: %q (tok=%d)", got, EstimateTokens(got))
	}

	// normalizeContextItem defaults.
	norm := normalizeContextItem(ContextItem{ID: "x1", Title: " T ", Content: " C ", Authority: "bogus", Freshness: "bogus"}, "sp")
	if norm.Citation != "fdb://sp/ext:projects/source/x1" || norm.Authority != AuthorityInferred || norm.Freshness != FreshnessUnknown || norm.Tokens <= 0 {
		t.Fatalf("unexpected normalizeContextItem result: %+v", norm)
	}

	// enforceBudget: remainingBudget == 0 drops all section items cleanly.
	secsZero := []ContextSection{
		{Key: SectionBrief, Items: []ContextItem{{ID: "1", Title: "B", Content: "Brief", Tokens: 10}}},
	}
	enforceBudget(secsZero, 50, 60)
	if len(secsZero[0].Items) != 0 || secsZero[0].DroppedCount != 1 {
		t.Fatalf("expected all items dropped when L1 >= budget, got %+v", secsZero[0])
	}

	// enforceBudget: single remaining item exceeding remainingBudget compresses content, then title, or drops.
	secsSingle := []ContextSection{
		{
			Key:             SectionBrief,
			AllocatedTokens: 5,
			Items: []ContextItem{
				{
					ID:        "solo",
					Title:     "Very Long Project Title That Needs Truncation When Budget Is Tiny",
					Content:   strings.Repeat("Detailed content body ", 40),
					Authority: AuthorityHuman,
					Freshness: FreshnessFresh,
					Tokens:    200,
				},
			},
		},
	}
	enforceBudget(secsSingle, 10, 0)
	if totalSectionTokens(secsSingle) > 10 || len(secsSingle[0].Items) != 1 || !secsSingle[0].Items[0].Compressed {
		t.Fatalf("expected single item compressed to <=10 tokens, got total=%d sec=%+v", totalSectionTokens(secsSingle), secsSingle[0])
	}

	// Remaining budget < 3 cannot fit even truncated title -> drops cleanly.
	secsTiny := []ContextSection{
		{
			Key:   SectionBrief,
			Items: []ContextItem{{ID: "tiny", Title: "Long Title Cannot Fit In Two Tokens", Content: "Body", Tokens: 20}},
		},
	}
	enforceBudget(secsTiny, 2, 0)
	if totalSectionTokens(secsTiny) > 2 || len(secsTiny[0].Items) != 0 || secsTiny[0].DroppedCount != 1 {
		t.Fatalf("expected single oversized item dropped when budget=2, got %+v", secsTiny[0])
	}

	// buildStaleReason variants.
	if r := buildStaleReason(&extsdk.DomainEvent{Type: "t", Data: []byte(`{"rev":"r9"}`)}, "u"); !strings.Contains(r, "rev=r9") {
		t.Fatalf("unexpected rev reason: %q", r)
	}
	if r := buildStaleReason(&extsdk.DomainEvent{Type: "t", Data: []byte(`{"version_no":7}`)}, "u"); !strings.Contains(r, "rev=v7") {
		t.Fatalf("unexpected version_no reason: %q", r)
	}
	if r := buildStaleReason(&extsdk.DomainEvent{Type: "t"}, "u"); !strings.Contains(r, "source changed (t): u") {
		t.Fatalf("unexpected plain reason: %q", r)
	}

	// buildPathFileURIs & encodeVFSRelPathForURI.
	if got := encodeVFSRelPathForURI("  "); got != "" {
		t.Fatalf("expected empty encoded path, got %q", got)
	}
	if got := buildPathFileURIs("", "a.md"); got != nil {
		t.Fatalf("expected nil for empty spaceSlug, got %v", got)
	}
	if got := buildPathFileURIs("sp", "/plain/doc.md"); len(got) != 1 || got[0] != "fdb://sp/vfs/file/plain/doc.md" {
		t.Fatalf("unexpected plain path URIs: %v", got)
	}
	if got := buildPathFileURIs("sp", "dir/my file.md"); len(got) != 2 || got[1] != "fdb://sp/vfs/file/dir/my%20file.md" {
		t.Fatalf("unexpected encoded path URIs: %v", got)
	}

	// ValidateTargetURI additional edge cases.
	for _, bad := range []string{
		" https://example.com",
		"https://example.com/" + strings.Repeat("a", 2050),
		"https://example.com/bad\tchar",
		"https:///no-host",
	} {
		if err := ValidateTargetURI(bad); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for %q, got %v", bad, err)
		}
	}

	// mapPGError coverage for 23503, 23514, 22P02, and generic error.
	if err := mapPGError("op", &pgconn.PgError{Code: "23503", ConstraintName: "fk_x"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for 23503, got %v", err)
	}
	if err := mapPGError("op", &pgconn.PgError{Code: "23514", Message: "chk"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23514, got %v", err)
	}
	if err := mapPGError("op", errors.New("other")); err == nil || !strings.Contains(err.Error(), "other") {
		t.Fatalf("expected wrapped generic error, got %v", err)
	}

	// Helper predicates.
	if !IsValidStatus(StatusActive) || !IsValidStatus(StatusPaused) || !IsValidStatus(StatusArchived) || IsValidStatus("x") {
		t.Fatal("IsValidStatus failed")
	}
	if !IsValidMemoryStatus(MemoryStatusArchived) || IsValidMemoryStatus("x") {
		t.Fatal("IsValidMemoryStatus failed")
	}
	if projectResourceURI("", "id1") != "fdb://default/ext:projects/project/id1" {
		t.Fatal("projectResourceURI empty spaceSlug fallback failed")
	}
	if memoryResourceURI("", "m1") != "fdb://default/ext:projects/memory/m1" {
		t.Fatal("memoryResourceURI empty spaceSlug fallback failed")
	}
}
