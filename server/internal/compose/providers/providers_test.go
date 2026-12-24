package providers

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func actorCtx(actor testkernel.TestActor, org auth.Organization) context.Context {
	return auth.WithPrincipal(context.Background(), auth.Principal{
		User:   actor.User,
		Org:    org,
		Scopes: []string{"*"},
	})
}

type stubChunkIndex struct {
	searchHits []platformdb.ChunkSearchHit
	byURI      map[string]platformdb.ChunkRecord
}

func (s *stubChunkIndex) ReplaceSourceChunks(context.Context, string, string, string, []platformdb.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *stubChunkIndex) UpsertChunk(context.Context, platformdb.ChunkRecord) (string, error) {
	return "", nil
}
func (s *stubChunkIndex) BulkReplaceChunks(context.Context, string, string, []string, []platformdb.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *stubChunkIndex) DeleteByURIs(context.Context, string, string, []string) (int, error) {
	return 0, nil
}
func (s *stubChunkIndex) DeleteByURIPrefix(context.Context, string, string, string, string) error {
	return nil
}
func (s *stubChunkIndex) DeleteByProvider(context.Context, string, string) error { return nil }
func (s *stubChunkIndex) DeleteByMeta(context.Context, string, string, []string, string, string) error {
	return nil
}
func (s *stubChunkIndex) RewriteRelPath(context.Context, string, string, string, string, string) error {
	return nil
}
func (s *stubChunkIndex) RewriteRelPathSubtree(context.Context, string, string, string, string) error {
	return nil
}
func (s *stubChunkIndex) ListSourceChunks(context.Context, string, string, string) ([]platformdb.ChunkRecord, error) {
	return nil, nil
}
func (s *stubChunkIndex) LookupFirstByURIs(_ context.Context, _ string, uris []string) (platformdb.ChunkRecord, bool) {
	for _, u := range uris {
		if rec, ok := s.byURI[u]; ok {
			return rec, true
		}
	}
	return platformdb.ChunkRecord{}, false
}
func (s *stubChunkIndex) ListByURIs(context.Context, string, []string, int) ([]platformdb.ChunkRecord, error) {
	return nil, nil
}
func (s *stubChunkIndex) ListVFSFileChunks(context.Context, string, string, string, int) ([]platformdb.ChunkRecord, error) {
	return nil, nil
}
func (s *stubChunkIndex) Search(_ context.Context, _ platformdb.ChunkSearchQuery) ([]platformdb.ChunkSearchHit, error) {
	return s.searchHits, nil
}
func (s *stubChunkIndex) HasPGVector(context.Context) bool { return false }
func (s *stubChunkIndex) SetPGVectorAvailable(bool)        {}
func (s *stubChunkIndex) EnsureHNSWIndex(context.Context, string, string, int, platformdb.MemoryLeaseFunc) error {
	return nil
}

type stubASR struct{}

func (stubASR) Transcribe(_ context.Context, _ meetings.TranscribeRequest) (*meetings.TranscribeResult, error) {
	return &meetings.TranscribeResult{
		Language:    "en",
		DurationSec: 90,
		Text:        "Quarterly planning transcript.",
		Segments: []meetings.TranscriptSegment{{
			StartMS:     12000,
			EndMS:       20000,
			SpeakerID:   "spk_1",
			SpeakerName: "Host",
			Text:        "Quarterly planning transcript.",
		}},
	}, nil
}

type basicStoreStub struct {
	spaces []storage.Space
}

func (b *basicStoreStub) BackendName() string { return "basic-stub" }
func (b *basicStoreStub) ListSpaces(context.Context) ([]storage.Space, error) {
	return b.spaces, nil
}
func (b *basicStoreStub) GetSpaceBySlug(_ context.Context, _, slug string) (storage.Space, error) {
	for _, sp := range b.spaces {
		if sp.Slug == slug {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}
func (b *basicStoreStub) CreateSpace(_ context.Context, in storage.CreateSpaceInput) (storage.Space, error) {
	return storage.Space{ID: "sp-x", Slug: in.Slug, Name: in.Name}, nil
}

func TestSharedHelpers(t *testing.T) {
	if _, ok := SearchScopeFromContext(nil); ok {
		t.Fatal("nil ctx SearchScopeFromContext should be false")
	}
	if _, ok := ResolveScopeFromContext(nil); ok {
		t.Fatal("nil ctx ResolveScopeFromContext should be false")
	}
	sc := &SearchScope{OrgID: "org-s", CanViewSensitive: true}
	sCtx := WithSearchScope(context.Background(), sc)
	if got, ok := SearchScopeFromContext(sCtx); !ok || got != sc {
		t.Fatalf("SearchScopeFromContext mismatch: %v %v", got, ok)
	}
	if CurrentOrgID(sCtx) != "org-s" || !CanViewSensitive(sCtx, nil) {
		t.Fatal("CurrentOrgID/CanViewSensitive from SearchScope failed")
	}

	rc := &ResolveScope{Space: storage.Space{ID: "sp-r", Slug: "eng"}, OrgID: "org-r", CanViewSensitive: false}
	rCtx := WithResolveScope(context.Background(), rc)
	if got, ok := ResolveScopeFromContext(rCtx); !ok || got != rc {
		t.Fatalf("ResolveScopeFromContext mismatch: %v %v", got, ok)
	}
	if CurrentOrgID(rCtx) != "org-r" || CanViewSensitive(rCtx, nil) {
		t.Fatal("CurrentOrgID/CanViewSensitive from ResolveScope failed")
	}
	if sp, ok := LookupSpaceForResolve(rCtx, nil, "eng"); !ok || sp.ID != "sp-r" {
		t.Fatalf("LookupSpaceForResolve from scope failed: %+v %v", sp, ok)
	}
	if _, ok := LookupSpaceForResolve(context.Background(), nil, "eng"); ok {
		t.Fatal("LookupSpaceForResolve with nil store should be false")
	}
	bStore := &basicStoreStub{spaces: []storage.Space{{ID: "sp-1", Slug: "alpha"}}}
	if sp, ok := LookupSpaceForResolve(context.Background(), bStore, "alpha"); !ok || sp.ID != "sp-1" {
		t.Fatalf("LookupSpaceForResolve fallback failed: %+v %v", sp, ok)
	}
	if _, ok := LookupSpaceForResolve(context.Background(), bStore, "missing"); ok {
		t.Fatal("LookupSpaceForResolve missing space should be false")
	}

	if CurrentOrgID(context.Background()) != DefaultOrgID {
		t.Fatalf("expected DefaultOrgID, got %s", CurrentOrgID(context.Background()))
	}
	if !CanViewSensitive(context.Background(), nil) {
		t.Fatal("nil authSvc should allow CanViewSensitive")
	}
	uid, role, perm, err := ResolveCallerSpacePerm(context.Background(), nil, "sp-1")
	if err != nil || uid != "local-dev" || role != auth.RoleOwner || perm != auth.PermAdmin {
		t.Fatalf("nil authSvc ResolveCallerSpacePerm mismatch: %q %q %q %v", uid, role, perm, err)
	}

	meta := SetHitHints(nil, "tables", "id1", "sp1", "/tables/id1")
	if meta[MetaKeyGroup] != "tables" || meta[MetaKeyItemID] != "id1" || meta[MetaKeySpaceID] != "sp1" || meta[MetaKeyRouteHint] != "/tables/id1" {
		t.Fatalf("SetHitHints mismatch: %+v", meta)
	}
	rmeta := SetResolveRouteHint(nil, "/r/1")
	if rmeta[MetaKeyRouteHint] != "/r/1" {
		t.Fatalf("SetResolveRouteHint mismatch: %+v", rmeta)
	}
	if u := CanonicalURI("eng", "tables", "table", "t1"); u != "fdb://eng/tables/table/t1" {
		t.Fatalf("CanonicalURI mismatch: %q", u)
	}
	if !MatchesAny("foo", "bar", "FOOBAR") || MatchesAny("baz", "bar", "") {
		t.Fatal("MatchesAny mismatch")
	}

	cleaned := StripMarkdown("<!-- c -->\n_Template: Demo_\n# Heading\n- **Bold** [Link](http://x) _italic_ ```go\ncode\n```")
	if !strings.Contains(cleaned, "Heading") || !strings.Contains(cleaned, "Bold Link italic") || strings.Contains(cleaned, "Template") {
		t.Fatalf("StripMarkdown unexpected: %q", cleaned)
	}
	if got := TruncateSnippet("abcdefghij", 5); got != "abcde..." {
		t.Fatalf("TruncateSnippet unexpected: %q", got)
	}
	if got := SummarizeRecordData(nil, 50); got != "" {
		t.Fatalf("empty SummarizeRecordData should be empty, got %q", got)
	}
	if got := SummarizeRecordData(map[string]any{"a": "val", "b": nil, "c": "   "}, 50); got != "a: val" {
		t.Fatalf("SummarizeRecordData unexpected: %q", got)
	}

	mid := uuid.NewString()
	if !IsInternalMeetingPath("/.meetings/"+mid+".md") || IsInternalMeetingPath("docs/notes.md") {
		t.Fatal("IsInternalMeetingPath mismatch")
	}
	if got := ExtractMeetingIDFromRelPath("sub/.meetings/" + mid + ".md"); got != mid {
		t.Fatalf("ExtractMeetingIDFromRelPath got %q want %q", got, mid)
	}
	if got := ExtractMeetingIDFromRelPath("docs/not-meeting.md"); got != "" {
		t.Fatalf("expected empty meeting ID for normal path, got %q", got)
	}
	if got := NormalizeDedupeKey("sp1", "  **Hi**  "); got != "sp1\x00hi" {
		t.Fatalf("NormalizeDedupeKey unexpected: %q", got)
	}
	if got := NormalizeDedupeKey("sp1", "   "); got != "" {
		t.Fatalf("empty NormalizeDedupeKey expected empty, got %q", got)
	}
	if got := DocumentDedupeKey("sp1", "/Docs/A.md", ""); got != "sp1\x00path:docs/a.md" {
		t.Fatalf("DocumentDedupeKey path unexpected: %q", got)
	}
	if got := DocumentDedupeKey("sp1", "", "fdb://eng/vfs/file/A.md#sec1"); got != "sp1\x00uri:fdb://eng/vfs/file/a.md" {
		t.Fatalf("DocumentDedupeKey uri unexpected: %q", got)
	}
	if got := DocumentDedupeKey("sp1", "", ""); got != "" {
		t.Fatalf("DocumentDedupeKey empty expected empty, got %q", got)
	}
	if ShortToken("1234567890") != "12345678" || ShortToken("1234") != "1234" {
		t.Fatal("ShortToken mismatch")
	}

	// ExtractApprovalSearchText
	t1, s1, f1 := ExtractApprovalSearchText(approvals.ApprovalRequest{
		Kind:           "table_mutation",
		Status:         "pending",
		ContextSummary: json.RawMessage(`{"title":"Update Deal","summary":"Raise ARR","customer":"Acme"}`),
	})
	if t1 != "Update Deal" || !strings.Contains(s1, "Raise ARR") || !strings.Contains(f1, "Acme") {
		t.Fatalf("ExtractApprovalSearchText mismatch: %q %q %q", t1, s1, f1)
	}
	t2, s2, _ := ExtractApprovalSearchText(approvals.ApprovalRequest{Kind: "general", Status: "pending"})
	if t2 != "Approval (general)" || s2 != "pending" {
		t.Fatalf("ExtractApprovalSearchText fallback mismatch: %q %q", t2, s2)
	}
}

func TestProviders_AllDomains_SearchResolveAndMCPBuiltin_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Migrate all Layer 3 modules wired by compose/providers.
	for _, fn := range []struct {
		name string
		run  func(context.Context) error
	}{
		{"kb", func(c context.Context) error { return kb.Migrate(c, k.Pool) }},
		{"tables", func(c context.Context) error { return tables.Migrate(c, k.Pool) }},
		{"conversations", func(c context.Context) error { return conversations.Migrate(c, k.Pool) }},
		{"projects", func(c context.Context) error { return projects.Migrate(c, k.Pool) }},
		{"meetings", func(c context.Context) error { return meetings.Migrate(c, k.Pool) }},
		{"workflows", func(c context.Context) error { return workflows.Migrate(c, k.Pool) }},
		{"devstudio", func(c context.Context) error { return devstudio.Migrate(c, k.Pool) }},
		{"collab", func(c context.Context) error { return collab.Migrate(c, k.Pool) }},
	} {
		if err := fn.run(ctx); err != nil {
			t.Fatalf("%s.Migrate: %v", fn.name, err)
		}
	}

	spA := k.CreateSpace(t, "prov-a", "Provider Space A", testkernel.WithSpaceModelPolicy("local_only"))
	spB := k.CreateSpace(t, "prov-b", "Provider Space B")
	member := k.CreateUser(t, "provmem", "provmem@test.local", "ProvMem!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, spA.Slug, member.User.ID, auth.PermRead)

	ownerCtx := actorCtx(k.Owner, k.Org)
	memCtx := actorCtx(member, k.Org)

	// Build real module services backed by TestKernel PG17.
	chunkIdx := &stubChunkIndex{
		byURI: map[string]platformdb.ChunkRecord{
			"fdb://prov-a/custom/doc/chunk-1": {
				SpaceID:    spA.ID,
				SourceURI:  "fdb://prov-a/custom/doc/chunk-1",
				Content:    "Fallback chunk body for deep lookup",
				AnchorMeta: map[string]any{"page": 2},
			},
		},
		searchHits: []platformdb.ChunkSearchHit{{
			ID:             "chk-1",
			SpaceID:        spA.ID,
			SourceProvider: "vfs",
			SourceKind:     "file",
			SourceURI:      "fdb://prov-a/vfs/file/docs/readme.md",
			HeadingPath:    "# Overview",
			Content:        "Provider architecture overview",
			Score:          0.92,
			AnchorMeta:     map[string]any{"rel_path": "docs/readme.md"},
		}},
	}
	kbSearch := kb.NewSearchServiceWithIndex(k.Pool, chunkIdx)
	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   k.DataDir,
		Pool:      k.Pool,
		EventBus:  k.EventBus,
		BlobStore: k.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	tblStore := tables.NewStore(k.Pool)
	convStore := conversations.NewPGStore(k.Pool)
	convSvc := conversations.NewService(convStore, nil, nil, nil)
	projSvc := projects.NewService(k.Pool, k.EventBus)
	meetSvc := meetings.NewService(k.Pool, k.EventBus)
	meetSvc.SetASRClient(stubASR{})
	wfSvc := workflows.NewService(k.Pool, nil, k.EventBus)
	devSvc, err := devstudio.NewService(devstudio.ServiceConfig{
		Pool:         k.Pool,
		Vault:        k.Vault,
		ArtifactsDir: k.DataDir,
		EventBus:     k.EventBus,
	})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}
	collabSvc := collab.NewService(k.Pool, k.EventBus)

	// --- Seed live data across ALL domains in spA (and one forbidden item in spB) ---
	sf, err := vfsSvc.WriteFile(ctx, spA.Slug, "docs/readme.md", []byte("# Hello VFS\nThis is a searchable VFS file."), "text/markdown", k.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:       k.Org.ID,
		SpaceID:     spA.ID,
		Slug:        "deals",
		Name:        "Deals Pipeline",
		Description: "Enterprise deals tracker",
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: "text"},
			{FieldKey: "salary_secret", Name: "Secret", Type: "text", Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	rec, err := tblStore.UpsertRecord(ctx, tws.Table.ID, tables.Actor{Type: tables.ActorUser, ID: k.Owner.User.ID}, tables.UpsertRecordInput{
		Data: map[string]any{
			"title":         "Acme Renewal",
			"salary_secret": "TOPSECRET_999",
		},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}
	if _, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   k.Org.ID,
		SpaceID: spB.ID,
		Slug:    "hidden-tbl",
		Name:    "Hidden Table",
	}); err != nil {
		t.Fatalf("CreateTable spB: %v", err)
	}

	pubProj, err := projSvc.CreateProject(ctx, projects.CreateProjectInput{
		OrgID:      k.Org.ID,
		SpaceID:    spA.ID,
		Slug:       "apollo",
		Name:       "Project Apollo",
		BriefMD:    "Apollo mission brief",
		Visibility: projects.VisibilitySpace,
		OwnerID:    k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject public: %v", err)
	}
	privProj, err := projSvc.CreateProject(ctx, projects.CreateProjectInput{
		OrgID:      k.Org.ID,
		SpaceID:    spA.ID,
		Slug:       "blackbox",
		Name:       "Private Blackbox",
		BriefMD:    "Classified project",
		Visibility: projects.VisibilityPrivate,
		OwnerID:    k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject private: %v", err)
	}
	memItem, err := projSvc.ProposeMemory(ctx, projects.ProposeMemoryInput{
		ProjectID:  pubProj.ID,
		Kind:       projects.MemoryKindDecision,
		Title:      "Use PG17",
		ContentMD:  "Standardize on PostgreSQL 17.",
		ProposedBy: k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("ProposeMemory: %v", err)
	}
	privMem, err := projSvc.ProposeMemory(ctx, projects.ProposeMemoryInput{
		ProjectID:  privProj.ID,
		Kind:       projects.MemoryKindDecision,
		Title:      "Secret Decision",
		ContentMD:  "Only for members.",
		ProposedBy: k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("ProposeMemory private: %v", err)
	}

	meet, err := meetSvc.TranscribeAndIngest(ctx, meetings.TranscribeInput{
		OrgID:       k.Org.ID,
		SpaceID:     spA.ID,
		SpaceSlug:   spA.Slug,
		Title:       "Quarterly Planning Sync",
		Source:      "upload",
		Filename:    "q.wav",
		MimeType:    "audio/wav",
		Audio:       []byte("RIFF0000WAVE"),
		ConsentMode: meetings.ConsentLocalPrivate,
		ConsentAck:  true,
		UserNotesMD: "Aligned on Q3 roadmap.",
	})
	if err != nil {
		t.Fatalf("TranscribeAndIngest: %v", err)
	}

	conv, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:     k.Org.ID,
		SpaceID:   spA.ID,
		ProjectID: privProj.ID,
		Title:     "Apollo Strategy Chat",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	apv, err := k.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          k.Org.ID,
		SpaceID:        spA.ID,
		Kind:           approvals.KindExtractImport,
		ContextSummary: json.RawMessage(`{"title":"Approve Deals Import","summary":"10 new rows"}`),
		Payload:        json.RawMessage(`{}`),
		RequestedBy:    k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}
	if _, err := k.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          k.Org.ID,
		SpaceID:        spB.ID,
		Kind:           "org_policy",
		ContextSummary: json.RawMessage(`{"title":"Space B Policy Approval"}`),
		Payload:        json.RawMessage(`{}`),
		RequestedBy:    k.Owner.User.ID,
	}); err != nil {
		t.Fatalf("Approvals.Create spB: %v", err)
	}

	wf, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:       k.Org.ID,
		SpaceID:     spA.ID,
		Name:        "Nightly Sync Pipeline",
		Description: "Runs nightly data sync",
		TriggerType: "manual",
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	app, err := devSvc.RegisterApp(ctx, devstudio.RegisterAppInput{
		OrgID:    k.Org.ID,
		SpaceID:  spA.ID,
		Slug:     "crm-lite",
		Name:     "CRM Lite App",
		Kind:     devstudio.AppKindViewApp,
		Manifest: map[string]any{"description": "Lightweight CRM app"},
	})
	if err != nil {
		t.Fatalf("RegisterApp: %v", err)
	}
	if _, err := devSvc.InstallSkill(ctx, devstudio.InstallSkillInput{
		OrgID:       k.Org.ID,
		Slug:        "sql-helper",
		Name:        "SQL Helper Skill",
		Description: "Writes safe SQL queries",
		ContentMD:   "# SQL Helper\nSafe SQL.",
	}); err != nil {
		t.Fatalf("InstallSkill: %v", err)
	}
	if _, err := devSvc.RegisterMCPServer(ctx, devstudio.RegisterMCPServerInput{
		OrgID:       k.Org.ID,
		SpaceID:     spA.ID,
		Slug:        "jira-mcp",
		Name:        "Jira MCP Connector",
		Transport:   devstudio.MCPTransportStreamableHTTP,
		EndpointURL: "https://mcp.example.com/jira",
	}); err != nil {
		t.Fatalf("RegisterMCPServer: %v", err)
	}

	if _, err := collabSvc.CreateComment(ctx, collab.CreateCommentInput{
		OrgID:     k.Org.ID,
		SpaceID:   spA.ID,
		TargetURI: "fdb://prov-a/projects/project/" + pubProj.ID,
		AuthorID:  k.Owner.User.ID,
		Body:      "Public comment about Apollo roadmap",
	}); err != nil {
		t.Fatalf("CreateComment public: %v", err)
	}
	if _, err := collabSvc.CreateComment(ctx, collab.CreateCommentInput{
		OrgID:     k.Org.ID,
		SpaceID:   spA.ID,
		TargetURI: "fdb://prov-a/projects/project/" + privProj.ID,
		AuthorID:  k.Owner.User.ID,
		Body:      "Secret comment about Apollo Blackbox",
	}); err != nil {
		t.Fatalf("CreateComment private: %v", err)
	}

	// --- 1. RegisterCoreInScope + RegisterMissingIntoRegistries ---
	c := extruntime.NewContainer()
	RegisterCoreInScope(nil, CoreDeps{}) // nil-safe
	coreScope := c.RootScope().Fork("core-test", extsdk.ScopeLevelHost)
	coreDeps := CoreDeps{
		Auth:          k.Auth,
		Store:         k.Store,
		KBVFS:         vfsSvc,
		KBSearch:      kbSearch,
		ChunkIndex:    chunkIdx,
		Tables:        tblStore,
		Approvals:     k.Approvals,
		Conversations: convSvc,
	}
	RegisterCoreInScope(coreScope, coreDeps)
	RegisterMissingIntoRegistries(c.Search(), c.Resolvers(), LegacyDeps{
		CoreDeps:  coreDeps,
		Projects:  projSvc,
		Meetings:  meetSvc,
		Workflows: wfSvc,
		DevStudio: devSvc,
		Collab:    collabSvc,
	})
	// Second call is idempotent (hits !Has / !HasProvider branches).
	RegisterMissingIntoRegistries(c.Search(), c.Resolvers(), LegacyDeps{
		CoreDeps:  coreDeps,
		Projects:  projSvc,
		Meetings:  meetSvc,
		Workflows: wfSvc,
		DevStudio: devSvc,
		Collab:    collabSvc,
	})

	// Build SearchScope for spA (owner & member).
	ownerScopeCtx := WithSearchScope(ownerCtx, &SearchScope{
		AllowedSpaceIDs:  []string{spA.ID},
		SpaceByID:        map[string]storage.Space{spA.ID: spA},
		SpaceBySlug:      map[string]storage.Space{spA.Slug: spA},
		DefaultSpaceSlug: spA.Slug,
		OrgID:            k.Org.ID,
		CanViewSensitive: true,
		IsAdminOrOwner:   true,
		PerTypeLimit:     10,
	})
	memScopeCtx := WithSearchScope(memCtx, &SearchScope{
		AllowedSpaceIDs:  []string{spA.ID},
		SpaceByID:        map[string]storage.Space{spA.ID: spA},
		SpaceBySlug:      map[string]storage.Space{spA.Slug: spA},
		DefaultSpaceSlug: spA.Slug,
		OrgID:            k.Org.ID,
		CanViewSensitive: false,
		IsAdminOrOwner:   false,
		PerTypeLimit:     10,
	})

	ownerP := k.PrincipalOf(k.Owner, "*")
	memP := k.PrincipalOf(member, "*")

	// Search across ALL providers for owner (empty query returns metadata hits; targeted queries test each domain).
	resAll, err := c.Search().Search(ownerScopeCtx, ownerP, extsdk.SearchQuery{Query: "", Limit: 10})
	if err != nil || len(resAll.Hits) < 8 {
		t.Fatalf("expected >= 8 metadata search hits across domains, got %d err=%v", len(resAll.Hits), err)
	}

	// Targeted search: KB, records (sensitive check!), projects (private ACL!), meetings, comments (private project URI ACL!).
	resKB, _ := (&KBSearchProvider{KBSearch: kbSearch}).Search(ownerScopeCtx, ownerP, extsdk.SearchQuery{Query: "overview", Limit: 5})
	if len(resKB.Hits) != 1 || resKB.Hits[0].Metadata[MetaKeyRelPath] != "docs/readme.md" {
		t.Fatalf("KBSearchProvider mismatch: %+v", resKB)
	}

	// Sensitive record search: owner matches TOPSECRET_999; member gets 0 hits (redacted & filtered!).
	recProv := &TableRecordsSearchProvider{Tables: tblStore, Auth: k.Auth}
	recOwner, err := recProv.Search(ownerScopeCtx, ownerP, extsdk.SearchQuery{Query: "TOPSECRET_999", Limit: 5})
	if err != nil || len(recOwner.Hits) != 1 {
		t.Fatalf("owner should find sensitive record, got %+v err=%v", recOwner, err)
	}
	recMem, err := recProv.Search(memScopeCtx, memP, extsdk.SearchQuery{Query: "TOPSECRET_999", Limit: 5})
	if err != nil || len(recMem.Hits) != 0 {
		t.Fatalf("ACL leak: member must NOT find hit matching only sensitive field, got %+v err=%v", recMem, err)
	}
	recMemPub, err := recProv.Search(memScopeCtx, memP, extsdk.SearchQuery{Query: "Acme", Limit: 5})
	if err != nil || len(recMemPub.Hits) != 1 || strings.Contains(recMemPub.Hits[0].Snippet, "TOPSECRET_999") {
		t.Fatalf("member public record search unexpected: %+v err=%v", recMemPub, err)
	}

	// Comments search: member MUST NOT see comment on private project!
	cmProv := &CollabCommentsSearchProvider{
		Collab: collabSvc,
		CheckURIProjectAccess: func(c context.Context, rawURI string, write bool) error {
			return CheckCollabURIProjectAccess(c, k.Auth, projSvc, rawURI, write)
		},
	}
	cmOwner, err := cmProv.Search(ownerScopeCtx, ownerP, extsdk.SearchQuery{Query: "Apollo", Limit: 5})
	if err != nil || len(cmOwner.Hits) != 2 {
		t.Fatalf("owner should see both Apollo comments, got %d err=%v", len(cmOwner.Hits), err)
	}
	cmMem, err := cmProv.Search(memScopeCtx, memP, extsdk.SearchQuery{Query: "Apollo", Limit: 5})
	if err != nil || len(cmMem.Hits) != 1 || strings.Contains(cmMem.Hits[0].Snippet, "Blackbox") {
		t.Fatalf("ACL leak: member should see only public Apollo comment, got %+v err=%v", cmMem, err)
	}

	// Meetings compact search
	mtRes, err := (&MeetingsSearchProvider{Meetings: meetSvc}).Search(ownerScopeCtx, ownerP, extsdk.SearchQuery{Query: "Quarterly", Limit: 5})
	if err != nil || len(mtRes.Hits) != 1 || mtRes.Hits[0].Title != "Quarterly Planning Sync" {
		t.Fatalf("MeetingsSearchProvider mismatch: %+v err=%v", mtRes, err)
	}

	// Projects search: member sees pubProj only, not privProj.
	prMem, err := (&ProjectsSearchProvider{Auth: k.Auth, Projects: projSvc}).Search(memScopeCtx, memP, extsdk.SearchQuery{Query: "", Limit: 10})
	if err != nil || len(prMem.Hits) != 1 || prMem.Hits[0].Title != "Project Apollo" {
		t.Fatalf("ProjectsSearchProvider member ACL mismatch: %+v err=%v", prMem, err)
	}

	// --- 2. Resolve EVERY fdb:// URI kind through ResolverRegistry ---
	resolveOwnerCtx := WithResolveScope(ownerCtx, &ResolveScope{Space: spA, OrgID: k.Org.ID, CanViewSensitive: true})
	resolveMemCtx := WithResolveScope(memCtx, &ResolveScope{Space: spA, OrgID: k.Org.ID, CanViewSensitive: false})

	mustResolve := func(cCtx context.Context, p extsdk.Principal, rawURI, wantTitle string) *extsdk.ResolvedResource {
		t.Helper()
		parsed, pErr := extsdk.ParseURI(rawURI)
		if pErr != nil {
			t.Fatalf("ParseURI(%q): %v", rawURI, pErr)
		}
		got, rErr := c.Resolvers().Resolve(cCtx, p, parsed)
		if rErr != nil || got == nil {
			t.Fatalf("Resolve(%q) failed: got=%+v err=%v", rawURI, got, rErr)
		}
		if wantTitle != "" && got.Title != wantTitle {
			t.Fatalf("Resolve(%q) title=%q want %q", rawURI, got.Title, wantTitle)
		}
		return got
	}

	// VFS by file ID + by path with anchor
	vfsByID := mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/vfs/file/"+sf.ID+"#sec1", "readme.md")
	if !strings.Contains(vfsByID.Summary, "Hello VFS") || vfsByID.Metadata[MetaKeyRouteHint] != "/spaces/prov-a?file=docs/readme.md#sec1" {
		t.Fatalf("VFS resolve by ID mismatch: %+v", vfsByID)
	}
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/kb/file/docs/readme.md", "readme.md")
	// Tables + Record (sensitive stripped for member!)
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/tables/table/"+tws.Table.ID, "Deals Pipeline")
	recResMem := mustResolve(resolveMemCtx, memP, "fdb://prov-a/tables/record/"+tws.Table.ID+"/"+rec.ID, "")
	if strings.Contains(recResMem.Summary, "TOPSECRET_999") {
		t.Fatalf("ACL leak: sensitive field leaked in record resolve summary: %+v", recResMem)
	}
	// Projects + Memory + Private ACL denial
	mustResolve(resolveMemCtx, memP, "fdb://prov-a/projects/project/"+pubProj.ID, "Project Apollo")
	mustResolve(resolveMemCtx, memP, "fdb://prov-a/projects/memory/"+memItem.ID, "Use PG17")
	privProjURI, _ := extsdk.ParseURI("fdb://prov-a/projects/project/" + privProj.ID)
	if _, err := c.Resolvers().Resolve(resolveMemCtx, memP, privProjURI); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden resolving private project for member, got %v", err)
	}
	privMemURI, _ := extsdk.ParseURI("fdb://prov-a/projects/memory/" + privMem.ID)
	if _, err := c.Resolvers().Resolve(resolveMemCtx, memP, privMemURI); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden resolving private memory for member, got %v", err)
	}
	// CheckCollabURIProjectAccess on memory URI + write check + non-project URI + invalid URI
	if err := CheckCollabURIProjectAccess(memCtx, k.Auth, projSvc, "fdb://prov-a/projects/memory/"+privMem.ID, false); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden on private memory comment URI, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(memCtx, k.Auth, projSvc, "fdb://prov-a/projects/project/"+pubProj.ID, true); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for read-only member write check, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(memCtx, k.Auth, projSvc, "fdb://prov-a/vfs/file/a.md", false); err != nil {
		t.Fatalf("non-project URI should return nil, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(memCtx, k.Auth, projSvc, "invalid-uri", false); err != nil {
		t.Fatalf("invalid URI should return nil, got %v", err)
	}
	if err := CheckProjectIDAccess(ownerCtx, k.Auth, projSvc, uuid.NewString(), false); err != nil {
		t.Fatalf("missing project ID should return nil, got %v", err)
	}
	// Meetings with #t=12000 anchor
	mRes := mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/meetings/meeting/"+meet.ID+"#t=12000", "Quarterly Planning Sync")
	if mRes.Metadata["t_ms"] != int64(12000) || mRes.Metadata[MetaKeyRouteHint] != "/meetings/"+meet.ID+"?t=12000" {
		t.Fatalf("meeting anchor resolve mismatch: %+v", mRes)
	}
	// Conversations (with project ACL!)
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/conversations/conversation/"+conv.ID, "Apollo Strategy Chat")
	convResolver := &ConversationsResolver{
		Store:         k.Store,
		Conversations: convSvc,
		CheckProjectAccess: func(cCtx context.Context, pid string) error {
			return CheckProjectIDAccess(cCtx, k.Auth, projSvc, pid, false)
		},
	}
	convURI, _ := extsdk.ParseURI("fdb://prov-a/chat/conversation/" + conv.ID)
	if _, err := convResolver.ResolveResource(resolveMemCtx, memP, convURI); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden resolving private-project conversation for member, got %v", err)
	}
	// Approvals, Workflows, DevStudio, DocumentChunkFallback
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/approvals/approval/"+apv.ID, "Approve Deals Import")
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/workflows/workflow/"+wf.ID, "Nightly Sync Pipeline")
	mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/devstudio/app/"+app.ID, "CRM Lite App")
	chkRes := mustResolve(resolveOwnerCtx, ownerP, "fdb://prov-a/custom/doc/chunk-1#p2", "chunk-1")
	if !strings.Contains(chkRes.Summary, "Fallback chunk body") {
		t.Fatalf("DocumentChunkFallbackResolver mismatch: %+v", chkRes)
	}

	// --- 3. All 8 Built-in MCP Tools via ToolRegistry ---
	mcpScope := c.RootScope().Fork("mcp-builtin", extsdk.ScopeLevelHost)
	deps := MCPBuiltinDeps{
		Auth:           k.Auth,
		Store:          k.Store,
		Gateway:        k.GatewayStore,
		KBSearch:       kbSearch,
		Tables:         tblStore,
		Approvals:      k.Approvals,
		RunnerRegistry: conversations.NewRunnerRegistry(),
	}
	RegisterMCPBuiltinToolsInScope(mcpScope, deps)
	// Also test idempotent RegisterMCPBuiltinTools
	RegisterMCPBuiltinTools(c.Tools(), deps)
	RegisterMCPBuiltinTools(nil, deps)
	RegisterMCPBuiltinToolsInScope(nil, deps)

	execTool := func(cCtx context.Context, p extsdk.Principal, name, argsJSON string) *extsdk.ToolResult {
		t.Helper()
		res, e := c.Tools().Execute(cCtx, extsdk.ToolInvocation{
			ToolName:  name,
			Arguments: json.RawMessage(argsJSON),
			Principal: p,
		})
		if e != nil || res == nil {
			t.Fatalf("Execute(%s) failed: res=%+v err=%v", name, res, e)
		}
		return res
	}

	// 1) fdbase_list_spaces: member sees only spA, owner sees spA+spB
	rSpacesMem := execTool(memCtx, memP, "fdbase_list_spaces", `{}`)
	if rSpacesMem.IsError || !strings.Contains(rSpacesMem.Content, spA.Slug) || strings.Contains(rSpacesMem.Content, spB.Slug) {
		t.Fatalf("fdbase_list_spaces member mismatch: %+v", rSpacesMem)
	}
	if rUnauth := execTool(ctx, extsdk.Principal{}, "fdbase_list_spaces", `{}`); !rUnauth.IsError {
		t.Fatalf("unauth fdbase_list_spaces should fail: %+v", rUnauth)
	}

	// 2) fdbase_search: empty query error, forbidden space error, explicit spA, all spaces, nil KBSearch
	if r := execTool(ownerCtx, ownerP, "fdbase_search", `{"query":""}`); !r.IsError {
		t.Fatalf("empty query should fail: %+v", r)
	}
	if r := execTool(memCtx, memP, "fdbase_search", `{"query":"overview","space":"prov-b"}`); !r.IsError {
		t.Fatalf("forbidden space search should fail: %+v", r)
	}
	if r := execTool(memCtx, memP, "fdbase_search", `{"query":"overview","space":"prov-a","limit":99}`); r.IsError || !strings.Contains(r.Content, "Provider architecture") {
		t.Fatalf("explicit space search mismatch: %+v", r)
	}
	if r := execTool(ownerCtx, ownerP, "fdbase_search", `{"query":"overview"}`); r.IsError || !strings.Contains(r.Content, "Provider architecture") {
		t.Fatalf("all-spaces search mismatch: %+v", r)
	}
	if r, _ := (MCPBuiltinDeps{}).handleSearch(ownerCtx, extsdk.ToolInvocation{Arguments: json.RawMessage(`{"query":"x"}`)}); r.IsError || !strings.Contains(r.Content, "unavailable") {
		t.Fatalf("nil KBSearch fallback mismatch: %+v", r)
	}

	// 3) fdbase_list_tables: member all-spaces omits spB hidden-tbl; explicit spB denied; explicit spA allowed
	rTblsMem := execTool(memCtx, memP, "fdbase_list_tables", `{}`)
	if rTblsMem.IsError || !strings.Contains(rTblsMem.Content, "Deals Pipeline") || strings.Contains(rTblsMem.Content, "Hidden Table") {
		t.Fatalf("fdbase_list_tables member ACL mismatch: %+v", rTblsMem)
	}
	if r := execTool(memCtx, memP, "fdbase_list_tables", `{"space":"prov-b"}`); !r.IsError {
		t.Fatalf("fdbase_list_tables forbidden space should fail: %+v", r)
	}
	if r := execTool(memCtx, memP, "fdbase_list_tables", `{"space":"prov-a"}`); r.IsError || !strings.Contains(r.Content, "Deals Pipeline") {
		t.Fatalf("fdbase_list_tables explicit spA mismatch: %+v", r)
	}

	// 4) fdbase_query_table: member gets stripped sensitive column; owner sees sensitive column
	if r := execTool(memCtx, memP, "fdbase_query_table", `{}`); !r.IsError {
		t.Fatalf("missing table_id should fail: %+v", r)
	}
	rQMem := execTool(memCtx, memP, "fdbase_query_table", `{"table_id":"`+tws.Table.ID+`","filter":{"title":"Acme Renewal"},"limit":200}`)
	if rQMem.IsError || !strings.Contains(rQMem.Content, "Acme Renewal") || strings.Contains(rQMem.Content, "TOPSECRET_999") {
		t.Fatalf("fdbase_query_table member sensitive stripping mismatch: %+v", rQMem)
	}
	rQOwner := execTool(ownerCtx, ownerP, "fdbase_query_table", `{"table_id":"`+tws.Table.ID+`"}`)
	if rQOwner.IsError || !strings.Contains(rQOwner.Content, "TOPSECRET_999") {
		t.Fatalf("fdbase_query_table owner should see sensitive column: %+v", rQOwner)
	}

	// 5) fdbase_propose_table_upsert: read-only member denied; owner stages HITL approval!
	if r := execTool(memCtx, memP, "fdbase_propose_table_upsert", `{"table_id":"`+tws.Table.ID+`","rows":[{"data":{"title":"Blocked"}}]}`); !r.IsError {
		t.Fatalf("read-only member must be denied propose_table_upsert: %+v", r)
	}
	if r := execTool(ownerCtx, ownerP, "fdbase_propose_table_upsert", `{"table_id":"`+tws.Table.ID+`","rows":[]}`); !r.IsError {
		t.Fatalf("empty rows should fail: %+v", r)
	}
	rProp := execTool(ownerCtx, ownerP, "fdbase_propose_table_upsert", `{"table_id":"`+tws.Table.ID+`","rows":[{"data":{"title":"New Deal"}}]}`)
	if rProp.IsError || !rProp.NeedsHITL || rProp.ApprovalID == "" || !strings.Contains(rProp.Content, "pending_approval") {
		t.Fatalf("fdbase_propose_table_upsert mismatch: %+v", rProp)
	}

	// 6) fdbase_get_approval: fetch approval created in step 5; member can read spA approval
	if r := execTool(ownerCtx, ownerP, "fdbase_get_approval", `{}`); !r.IsError {
		t.Fatalf("missing approval_id should fail: %+v", r)
	}
	rApv := execTool(memCtx, memP, "fdbase_get_approval", `{"approval_id":"`+rProp.ApprovalID+`"}`)
	if rApv.IsError || !strings.Contains(rApv.Content, rProp.ApprovalID) {
		t.Fatalf("fdbase_get_approval mismatch: %+v", rApv)
	}

	// 7) fdbase_read_resource: valid, invalid URI, forbidden space
	rRead := execTool(memCtx, memP, "fdbase_read_resource", `{"uri":"fdb://prov-a/tables/table/deals"}`)
	if rRead.IsError || !strings.Contains(rRead.Content, spA.ID) {
		t.Fatalf("fdbase_read_resource mismatch: %+v", rRead)
	}
	if r := execTool(memCtx, memP, "fdbase_read_resource", `{"uri":"fdb://prov-b/tables/table/hidden-tbl"}`); !r.IsError {
		t.Fatalf("fdbase_read_resource forbidden space should fail: %+v", r)
	}
	if r := execTool(memCtx, memP, "fdbase_read_resource", `{"uri":"http://bad"}`); !r.IsError {
		t.Fatalf("fdbase_read_resource invalid URI should fail: %+v", r)
	}

	// 8) fdbase_list_runtimes: verifies local_only space policy resolution!
	rRun := execTool(memCtx, memP, "fdbase_list_runtimes", `{"space":"prov-a"}`)
	if rRun.IsError || !strings.Contains(rRun.Content, `"model_policy":"local_only"`) {
		t.Fatalf("fdbase_list_runtimes expected local_only policy, got %+v", rRun)
	}
	if r := execTool(memCtx, memP, "fdbase_list_runtimes", `{"space":"prov-b"}`); !r.IsError {
		t.Fatalf("fdbase_list_runtimes forbidden space should fail: %+v", r)
	}

	// Verify basic-store fallback & nil-guard paths in mcp_builtin.go
	bStore := &basicStoreStub{spaces: []storage.Space{spA, spB}}
	basicList, err := listAccessibleSpacesMCP(memCtx, k.Auth, bStore, "")
	if err != nil || len(basicList) != 1 || basicList[0].ID != spA.ID {
		t.Fatalf("listAccessibleSpacesMCP basic store mismatch: %+v err=%v", basicList, err)
	}
	if _, err := (MCPBuiltinDeps{}).handleListTables(ownerCtx, extsdk.ToolInvocation{Arguments: json.RawMessage(`{invalid`)}); err != nil {
		t.Fatalf("handleListTables should return ToolResult error, not Go err: %v", err)
	}
	if res, _ := (MCPBuiltinDeps{}).handleListTables(ownerCtx, extsdk.ToolInvocation{}); !res.IsError {
		t.Fatal("nil Tables should return IsError")
	}
	if res, _ := (MCPBuiltinDeps{}).handleGetApproval(ownerCtx, extsdk.ToolInvocation{Arguments: json.RawMessage(`{"approval_id":"1"}`)}); !res.IsError {
		t.Fatal("nil Approvals should return IsError")
	}

	// Dispose scopes cleanly
	_ = mcpScope.Dispose(ctx)
	_ = coreScope.Dispose(ctx)
}

func TestProviders_BoundaryGuardsAndErrorPaths(t *testing.T) {
	ctx := context.Background()
	p := extsdk.Principal{UserID: "u1", OrgID: DefaultOrgID, Role: auth.RoleOwner}
	q := extsdk.SearchQuery{Query: "test", Limit: 5}
	emptyScopeCtx := WithSearchScope(ctx, &SearchScope{OrgID: DefaultOrgID})

	// Nil-service & missing-scope guards across all SearchProviders
	searchProvs := []extsdk.SearchProvider{
		&ApprovalsSearchProvider{},
		&CollabCommentsSearchProvider{},
		&ConversationsSearchProvider{},
		&DevStudioSearchProvider{},
		&KBSearchProvider{},
		&MeetingsSearchProvider{},
		&ProjectsSearchProvider{},
		&TablesSearchProvider{},
		&TableRecordsSearchProvider{},
		&WorkflowsSearchProvider{},
	}
	for _, sp := range searchProvs {
		if sp.SearchProviderName() == "" {
			t.Fatalf("empty SearchProviderName on %T", sp)
		}
		if res, err := sp.Search(ctx, p, q); err != nil || len(res.Hits) != 0 {
			t.Fatalf("%T nil-service search expected empty, got %+v %v", sp, res, err)
		}
		if res, err := sp.Search(emptyScopeCtx, p, q); err != nil || len(res.Hits) != 0 {
			t.Fatalf("%T empty-scope search expected empty, got %+v %v", sp, res, err)
		}
	}

	// Nil-service & CanResolve guards across all ResourceResolvers
	uriSample, _ := extsdk.ParseURI("fdb://sp/unknown/thing/1")
	resolvers := []extsdk.ResourceResolver{
		&ApprovalsResolver{},
		&ConversationsResolver{},
		&DevStudioResolver{},
		&VFSFileResolver{},
		&DocumentChunkFallbackResolver{},
		&MeetingsResolver{},
		&ProjectsResolver{},
		&TablesResolver{},
		&WorkflowsResolver{},
	}
	for _, rr := range resolvers {
		if rr.CanResolve(uriSample) {
			t.Fatalf("%T should not resolve unknown URI", rr)
		}
		if got, err := rr.ResolveResource(ctx, p, uriSample); err != nil || got != nil {
			t.Fatalf("%T nil-service resolve expected (nil, nil), got (%+v, %v)", rr, got, err)
		}
	}

	// RegisterMissingIntoRegistries on completely fresh registries (no prior RegisterCoreInScope)
	k := testkernel.NewTestKernel(t)
	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := projects.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	if err := workflows.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("devstudio.Migrate: %v", err)
	}
	if err := collab.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}

	vfsSvc, _ := kb.NewVFSService(kb.VFSConfig{DataDir: k.DataDir, Pool: k.Pool, BlobStore: k.BlobStore})
	kbSearch := kb.NewSearchServiceWithIndex(k.Pool, &stubChunkIndex{})
	tblStore := tables.NewStore(k.Pool)
	convSvc := conversations.NewService(conversations.NewPGStore(k.Pool), nil, nil, nil)
	projSvc := projects.NewService(k.Pool, k.EventBus)
	meetSvc := meetings.NewService(k.Pool, k.EventBus)
	wfSvc := workflows.NewService(k.Pool, nil, k.EventBus)
	devSvc, _ := devstudio.NewService(devstudio.ServiceConfig{Pool: k.Pool, Vault: k.Vault, ArtifactsDir: k.DataDir})
	collabSvc := collab.NewService(k.Pool, k.EventBus)

	freshSR := extruntime.NewSearchRegistry()
	freshRR := extruntime.NewResolverRegistry()
	RegisterMissingIntoRegistries(freshSR, freshRR, LegacyDeps{
		CoreDeps: CoreDeps{
			Auth:          k.Auth,
			Store:         k.Store,
			KBVFS:         vfsSvc,
			KBSearch:      kbSearch,
			ChunkIndex:    &stubChunkIndex{},
			Tables:        tblStore,
			Approvals:     k.Approvals,
			Conversations: convSvc,
		},
		Projects:  projSvc,
		Meetings:  meetSvc,
		Workflows: wfSvc,
		DevStudio: devSvc,
		Collab:    collabSvc,
	})
	for _, wantName := range []string{"documents", "tables", "records", "projects", "meetings", "conversations", "approvals", "workflows", "devstudio", "comments"} {
		if !freshSR.Has(wantName) {
			t.Fatalf("fresh SearchRegistry missing provider %q", wantName)
		}
	}
	for _, wantProv := range []string{"vfs", "tables", "projects", "meetings", "conversations", "workflows", "approvals", "devstudio"} {
		if !freshRR.HasProvider(wantProv) {
			t.Fatalf("fresh ResolverRegistry missing provider %q", wantProv)
		}
	}

	// RegisterMCPBuiltinTools on a fresh ToolRegistry (covers non-skipping register loop)
	freshTools := extruntime.NewToolRegistry()
	mcpDeps := MCPBuiltinDeps{
		Auth:   k.Auth,
		Store:  k.Store,
		Tables: tblStore,
	}
	RegisterMCPBuiltinTools(freshTools, mcpDeps)
	if len(freshTools.List()) != 8 {
		t.Fatalf("expected 8 tools registered in fresh ToolRegistry, got %d", len(freshTools.List()))
	}

	// Additional helper & error branches:
	// - CanViewSensitive with non-nil Auth and no principal / member principal / owner principal
	spA := k.CreateSpace(t, "guard-a", "Guard Space A")
	mem := k.CreateUser(t, "guardmem", "guardmem@test.local", "GuardMem!2026", auth.RoleMember)
	ownerCtx := actorCtx(k.Owner, k.Org)
	memCtx := actorCtx(mem, k.Org)

	if CanViewSensitive(ctx, k.Auth) {
		t.Fatal("unauth CanViewSensitive should be false")
	}
	if CanViewSensitive(memCtx, k.Auth) {
		t.Fatal("member CanViewSensitive should be false")
	}
	if !CanViewSensitive(ownerCtx, k.Auth) {
		t.Fatal("owner CanViewSensitive should be true")
	}
	if CurrentOrgID(ownerCtx) != k.Org.ID {
		t.Fatalf("CurrentOrgID from principal mismatch: %s", CurrentOrgID(ownerCtx))
	}
	if _, _, _, err := ResolveCallerSpacePerm(ctx, k.Auth, spA.ID); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized, got %v", err)
	}
	if _, _, _, err := ResolveCallerSpacePerm(memCtx, k.Auth, spA.ID); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for outsider member, got %v", err)
	}
	if err := CheckProjectAccess(ownerCtx, k.Auth, projSvc, nil, false); !errors.Is(err, projects.ErrNotFound) {
		t.Fatalf("expected projects.ErrNotFound for nil project, got %v", err)
	}
	if err := CheckProjectIDAccess(ownerCtx, k.Auth, nil, "id", false); err != nil {
		t.Fatalf("nil projSvc CheckProjectIDAccess should be nil, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(ownerCtx, k.Auth, projSvc, "fdb://guard-a/projects/project/"+uuid.NewString(), false); err != nil {
		t.Fatalf("missing project in CheckCollabURIProjectAccess should be nil, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(ownerCtx, k.Auth, projSvc, "fdb://guard-a/projects/memory/"+uuid.NewString(), false); err != nil {
		t.Fatalf("missing memory in CheckCollabURIProjectAccess should be nil, got %v", err)
	}
	if err := CheckCollabURIProjectAccess(ownerCtx, k.Auth, projSvc, "fdb://guard-a/projects/other/1", false); err != nil {
		t.Fatalf("unknown project kind should be nil, got %v", err)
	}

	// MCP helper error branches: mcpToolJSON marshal error, mcpToolErr(nil), nil auth/store fallbacks, bad JSON args
	if r := mcpToolJSON(make(chan int)); !r.IsError {
		t.Fatal("mcpToolJSON on chan should return IsError")
	}
	if r := mcpToolErr(nil); !r.IsError || r.Content != "unknown error" {
		t.Fatalf("mcpToolErr(nil) unexpected: %+v", r)
	}
	if currentOrgIDMCP(ctx) != mcpDefaultOrgID || currentUserIDMCP(ctx) != "" {
		t.Fatal("default MCP org/user fallback mismatch")
	}
	if !canViewSensitiveMCP(ctx, nil) || canViewSensitiveMCP(ctx, k.Auth) {
		t.Fatal("canViewSensitiveMCP mismatch")
	}
	if act := currentTableActorMCP(ctx); act.ID != "local-dev" {
		t.Fatalf("default currentTableActorMCP mismatch: %+v", act)
	}
	if spList, err := listAccessibleSpacesMCP(ctx, nil, nil, ""); err != nil || len(spList) != 0 {
		t.Fatalf("nil auth & nil store listAccessibleSpacesMCP mismatch: %v %v", spList, err)
	}
	if spList, err := listAccessibleSpacesMCP(ctx, nil, k.Store, ""); err != nil || len(spList) == 0 {
		t.Fatalf("nil auth live store listAccessibleSpacesMCP mismatch: %v %v", spList, err)
	}
	if (MCPBuiltinDeps{}).resolveSpaceModelPolicy(ctx, "") != conversations.SpaceModelPolicyAny {
		t.Fatal("empty spaceID resolveSpaceModelPolicy should return any")
	}
	if (MCPBuiltinDeps{Store: k.Store}).resolveSpaceModelPolicy(ctx, spA.ID) != conversations.SpaceModelPolicyAny {
		t.Fatal("default space resolveSpaceModelPolicy should return any")
	}
	// Malformed JSON on remaining MCP handlers
	badArgs := extsdk.ToolInvocation{Arguments: json.RawMessage(`{bad`)}
	for _, fn := range []extsdk.ToolHandler{
		mcpDeps.handleSearch,
		mcpDeps.handleQueryTable,
		mcpDeps.handleProposeTableUpsert,
		mcpDeps.handleReadResource,
		mcpDeps.handleGetApproval,
		mcpDeps.handleListRuntimes,
	} {
		if r, _ := fn(ownerCtx, badArgs); !r.IsError {
			t.Fatalf("expected IsError on malformed JSON args, got %+v", r)
		}
	}
	// TablesResolver malformed record URI (no slash) + missing table
	tr := &TablesResolver{Store: k.Store, Auth: k.Auth, Tables: tblStore}
	badRecURI, _ := extsdk.ParseURI("fdb://guard-a/tables/record/noslash")
	if got, err := tr.ResolveResource(ownerCtx, p, badRecURI); err != nil || got != nil {
		t.Fatalf("malformed record URI expected (nil, nil), got (%+v, %v)", got, err)
	}
	// VFSFileResolver missing file returns (nil, nil)
	vr := &VFSFileResolver{Store: k.Store, VFS: vfsSvc}
	missFileURI, _ := extsdk.ParseURI("fdb://guard-a/vfs/file/nonexistent.md")
	if got, err := vr.ResolveResource(ownerCtx, p, missFileURI); err != nil || got != nil {
		t.Fatalf("missing VFS file expected (nil, nil), got (%+v, %v)", got, err)
	}
	// DocumentChunkFallbackResolver missing URI returns (nil, nil)
	cr := &DocumentChunkFallbackResolver{Store: k.Store, ChunkIndex: &stubChunkIndex{}}
	if got, err := cr.ResolveResource(ownerCtx, p, missFileURI); err != nil || got != nil {
		t.Fatalf("missing chunk fallback expected (nil, nil), got (%+v, %v)", got, err)
	}
}
