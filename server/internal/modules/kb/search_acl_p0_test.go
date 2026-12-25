package kb_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyACLChunkIndex struct {
	hits        []contracts.ChunkSearchHit
	lastQueries []contracts.ChunkSearchQuery
}

func (s *spyACLChunkIndex) ReplaceSourceChunks(context.Context, string, string, string, []contracts.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *spyACLChunkIndex) UpsertChunk(context.Context, contracts.ChunkRecord) (string, error) {
	return "", nil
}
func (s *spyACLChunkIndex) BulkReplaceChunks(context.Context, string, string, []string, []contracts.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *spyACLChunkIndex) DeleteByURIs(context.Context, string, string, []string) (int, error) {
	return 0, nil
}
func (s *spyACLChunkIndex) DeleteByURIPrefix(context.Context, string, string, string, string) error {
	return nil
}
func (s *spyACLChunkIndex) DeleteByProvider(context.Context, string, string) error { return nil }
func (s *spyACLChunkIndex) DeleteByMeta(context.Context, string, string, []string, string, string) error {
	return nil
}
func (s *spyACLChunkIndex) RewriteRelPath(context.Context, string, string, string, string, string) error {
	return nil
}
func (s *spyACLChunkIndex) RewriteRelPathSubtree(context.Context, string, string, string, string) error {
	return nil
}
func (s *spyACLChunkIndex) ListSourceChunks(context.Context, string, string, string) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *spyACLChunkIndex) LookupFirstByURIs(context.Context, string, []string) (contracts.ChunkRecord, bool) {
	return contracts.ChunkRecord{}, false
}
func (s *spyACLChunkIndex) ListByURIs(context.Context, string, []string, int) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *spyACLChunkIndex) ListVFSFileChunks(context.Context, string, string, string, int) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *spyACLChunkIndex) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.lastQueries = append(s.lastQueries, q)
	return s.hits, nil
}
func (s *spyACLChunkIndex) HasPGVector(context.Context) bool { return false }
func (s *spyACLChunkIndex) SetPGVectorAvailable(bool)        {}
func (s *spyACLChunkIndex) EnsureHNSWIndex(context.Context, string, string, int, contracts.MemoryLeaseFunc) error {
	return nil
}

func TestSearchService_SQLAllowedPrincipalsPushdown_And_PublicChannelDecisions20(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	var deptAID, deptBID string
	if err := tk.Pool.QueryRow(ctx, `INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Finance-P0') RETURNING id::text`, tk.Org.ID).Scan(&deptAID); err != nil {
		t.Fatalf("insert dept A: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Marketing-P0') RETURNING id::text`, tk.Org.ID).Scan(&deptBID); err != nil {
		t.Fatalf("insert dept B: %v", err)
	}

	userA := tk.CreateUser(t, "p0-usera-"+uuid.NewString()[:6], "p0a@example.com", "StrongPass!123", coreauth.RoleMember)
	userB := tk.CreateUser(t, "p0-userb-"+uuid.NewString()[:6], "p0b@example.com", "StrongPass!123", coreauth.RoleMember)
	if _, err := tk.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, userA.User.ID, deptAID); err != nil {
		t.Fatalf("assign dept A: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, userB.User.ID, deptBID); err != nil {
		t.Fatalf("assign dept B: %v", err)
	}

	sp := tk.CreateSpace(t, "p0-acl-"+uuid.NewString()[:6], "P0 ACL Space")
	for _, did := range []string{deptAID, deptBID} {
		if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, coreauth.UpsertSpaceGrantInput{
			SpaceID:     sp.ID,
			SubjectType: coreauth.SubjectDepartment,
			SubjectID:   did,
			Permission:  coreauth.PermRead,
		}); err != nil {
			t.Fatalf("UpsertSpaceGrant: %v", err)
		}
	}

	vfs := vfsPlugin.VFS()
	searchSvc := vfsPlugin.Search()

	pubFile, err := vfs.WriteFile(ctx, sp.Slug, "public/report-2026.md", []byte("Quarterly public report"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile public: %v", err)
	}
	secFile, err := vfs.WriteFile(ctx, sp.Slug, "finance/report-2026.md", []byte("Confidential payroll report"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile finance: %v", err)
	}
	// Restrict finance/ strictly to Dept A + Owner (note: even Owner must be blocked in public #channel!).
	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFolder,
		TargetPath: "finance",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{
			{SubjectType: kb.ACLSubjectDepartment, SubjectID: deptAID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermRead},
			{SubjectType: kb.ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("UpsertACLPolicy: %v", err)
	}

	// 1. Native PG17 SearchService.Search SQL pushdown on space_file_fts.allowed_principals:
	// 1a. Public #channel principals ['space:<id>'] -> MUST return ONLY public/report-2026.md.
	pubHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs:   []string{sp.ID},
		AllowedPrincipals: kb.BuildPublicChannelPrincipals(sp.ID),
		Query:             "report-2026",
	})
	if err != nil {
		t.Fatalf("Search public channel: %v", err)
	}
	if len(pubHits) != 1 || pubHits[0].HeadingPath != "public/report-2026.md" {
		t.Fatalf("public channel SQL pushdown expected only [public/report-2026.md], got %+v", pubHits)
	}

	// 1b. Dept A user in private/DM -> returns BOTH public and finance.
	deptAHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs:   []string{sp.ID},
		AllowedPrincipals: kb.BuildCallerPrincipals(sp.ID, userA.User.ID, deptAID),
		Query:             "report-2026",
	})
	if err != nil {
		t.Fatalf("Search dept A: %v", err)
	}
	if len(deptAHits) != 2 {
		t.Fatalf("dept A private search expected 2 hits, got %d: %+v", len(deptAHits), deptAHits)
	}

	// 1c. Dept B user in private/DM -> returns ONLY public.
	deptBHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs:   []string{sp.ID},
		AllowedPrincipals: kb.BuildCallerPrincipals(sp.ID, userB.User.ID, deptBID),
		Query:             "report-2026",
	})
	if err != nil {
		t.Fatalf("Search dept B: %v", err)
	}
	if len(deptBHits) != 1 || deptBHits[0].HeadingPath != "public/report-2026.md" {
		t.Fatalf("dept B private search expected only [public/report-2026.md], got %+v", deptBHits)
	}

	// 1d. Explicitly empty AllowedPrincipals []string{} -> fail-closed 0 hits.
	emptyHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs:   []string{sp.ID},
		AllowedPrincipals: []string{},
		Query:             "report-2026",
	})
	if err != nil {
		t.Fatalf("Search empty principals: %v", err)
	}
	if len(emptyHits) != 0 {
		t.Fatalf("empty AllowedPrincipals must fail closed with 0 hits, got %+v", emptyHits)
	}

	// 2. ChunkIndexStore attached: AllowedPrincipals propagated AND restricted VFS hits filtered by SQL.
	spy := &spyACLChunkIndex{
		hits: []contracts.ChunkSearchHit{
			{
				ID:             "c-pub",
				SpaceID:        sp.ID,
				SourceProvider: kb.SourceProviderVFS,
				SourceKind:     kb.SourceKindFile,
				SourceURI:      kb.BuildFileSourceURI(sp.Slug, pubFile.ID),
				HeadingPath:    "public/report-2026.md",
				Content:        "Quarterly public report",
				AnchorMeta:     map[string]any{"file_id": pubFile.ID, "rel_path": "public/report-2026.md"},
				Score:          0.9,
			},
			{
				ID:             "c-sec",
				SpaceID:        sp.ID,
				SourceProvider: kb.SourceProviderVFS,
				SourceKind:     kb.SourceKindFile,
				SourceURI:      kb.BuildFileSourceURI(sp.Slug, secFile.ID),
				HeadingPath:    "finance/report-2026.md",
				Content:        "Confidential payroll report",
				AnchorMeta:     map[string]any{"file_id": secFile.ID, "rel_path": "finance/report-2026.md"},
				Score:          0.99,
			},
		},
	}
	ragSearch := kb.NewSearchServiceWithIndex(tk.Pool, spy)
	ragPubHits, err := ragSearch.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs:   []string{sp.ID},
		AllowedPrincipals: kb.BuildPublicChannelPrincipals(sp.ID),
		Query:             "report",
	})
	if err != nil {
		t.Fatalf("RAG Search public channel: %v", err)
	}
	if len(spy.lastQueries) != 1 || len(spy.lastQueries[0].AllowedPrincipals) != 1 || spy.lastQueries[0].AllowedPrincipals[0] != "space:"+sp.ID {
		t.Fatalf("ChunkSearchQuery did not receive public AllowedPrincipals: %+v", spy.lastQueries)
	}
	if len(ragPubHits) != 1 || ragPubHits[0].ChunkID != "c-pub" {
		t.Fatalf("RAG Search must drop restricted finance hit for public channel, got %+v", ragPubHits)
	}

	// 3. Cordis Plugin tools (vfs.search, vfs.list_files, vfs.read_file) enforce DECISIONS #20
	//    when ConversationVisibility == "space" even for Org Owner!
	ownerPrincipal := extsdk.Principal{
		OrgID:  tk.Org.ID,
		UserID: tk.Owner.User.ID,
		Role:   coreauth.RoleOwner,
		Scopes: []string{"*"},
	}

	// 3a. vfs.search in public #channel: Owner MUST NOT see finance/report-2026.md!
	searchArgs, _ := json.Marshal(map[string]any{"query": "report-2026", "space_id": sp.ID})
	res, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:               "vfs.search",
		Arguments:              searchArgs,
		Principal:              ownerPrincipal,
		SpaceSlug:              sp.Slug,
		ConversationVisibility: "space",
	})
	if err != nil || res.IsError {
		t.Fatalf("vfs.search public channel unexpected error: res=%+v err=%v", res, err)
	}
	if strings.Contains(string(res.Data), "finance/report-2026.md") {
		t.Fatalf("DECISIONS #20 VIOLATION: vfs.search leaked restricted finance doc in public channel: %s", string(res.Data))
	}
	if !strings.Contains(string(res.Data), "public/report-2026.md") {
		t.Fatalf("vfs.search public channel should still return public doc: %s", string(res.Data))
	}

	// 3b. vfs.list_files in public #channel: Owner MUST NOT see restricted finance folder!
	listArgs, _ := json.Marshal(map[string]any{"space_slug": sp.Slug, "path": ""})
	res, err = tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:               "vfs.list_files",
		Arguments:              listArgs,
		Principal:              ownerPrincipal,
		SpaceSlug:              sp.Slug,
		ConversationVisibility: "space",
	})
	if err != nil || res.IsError {
		t.Fatalf("vfs.list_files public channel unexpected error: res=%+v err=%v", res, err)
	}
	if strings.Contains(string(res.Data), "finance") {
		t.Fatalf("DECISIONS #20 VIOLATION: vfs.list_files leaked restricted finance folder in public channel: %s", string(res.Data))
	}

	// 3c. vfs.read_file in public #channel: Owner MUST be denied reading finance/report-2026.md!
	readSecArgs, _ := json.Marshal(map[string]any{"space_slug": sp.Slug, "path": "finance/report-2026.md"})
	res, err = tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:               "vfs.read_file",
		Arguments:              readSecArgs,
		Principal:              ownerPrincipal,
		SpaceSlug:              sp.Slug,
		ConversationVisibility: "space",
	})
	if err != nil {
		t.Fatalf("vfs.read_file transport err: %v", err)
	}
	if !res.IsError || strings.Contains(res.Content, "Confidential payroll") {
		t.Fatalf("DECISIONS #20 VIOLATION: vfs.read_file leaked restricted file in public channel: %+v", res)
	}

	// 3d. Same Owner in private conversation CAN read & search finance/report-2026.md.
	res, err = tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:               "vfs.read_file",
		Arguments:              readSecArgs,
		Principal:              ownerPrincipal,
		SpaceSlug:              sp.Slug,
		ConversationVisibility: "private",
	})
	if err != nil || res.IsError || !strings.Contains(res.Content, "Confidential payroll") {
		t.Fatalf("vfs.read_file in private conv should succeed for authorized owner: res=%+v err=%v", res, err)
	}
}
