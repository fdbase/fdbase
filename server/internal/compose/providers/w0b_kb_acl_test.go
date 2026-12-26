package providers

import (
	"context"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyACLChunkIndex struct {
	contracts.ChunkIndexStore
	lastSearchQuery contracts.ChunkSearchQuery
	searchHits      []contracts.ChunkSearchHit
	byURI           map[string]contracts.ChunkRecord
}

func (s *spyACLChunkIndex) HasPGVector(context.Context) bool { return false }
func (s *spyACLChunkIndex) SetPGVectorAvailable(bool)        {}

func (s *spyACLChunkIndex) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.lastSearchQuery = q
	return append([]contracts.ChunkSearchHit(nil), s.searchHits...), nil
}

func (s *spyACLChunkIndex) LookupFirstByURIs(_ context.Context, spaceID string, uris []string) (contracts.ChunkRecord, bool) {
	for _, u := range uris {
		if rec, ok := s.byURI[u]; ok && (rec.SpaceID == "" || rec.SpaceID == spaceID) {
			return rec, true
		}
	}
	return contracts.ChunkRecord{}, false
}

func TestW0B_KBSearchAndResolvers_FailClosedOnRestrictedVFSAndExternalConnectorChunks_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	owner := k.Owner
	alice := k.CreateUser(t, "w0balice", "w0balice@test.local", "W0bAlice!2026", auth.RoleMember)
	bob := k.CreateUser(t, "w0bbob", "w0bbob@test.local", "W0bBob!2026", auth.RoleMember)

	sp := k.CreateSpace(t, "w0b-kb-acl", "W0B KB ACL")
	k.GrantSpaceAccess(t, sp.Slug, alice.User.ID, auth.PermRead)
	k.GrantSpaceAccess(t, sp.Slug, bob.User.ID, auth.PermRead)

	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir: k.DataDir,
		Pool:    k.Pool,
		Auth:    k.Auth,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	if _, err := vfs.CreateFolder(ctx, sp.Slug, "payroll"); err != nil {
		t.Fatalf("CreateFolder(payroll): %v", err)
	}
	payrollFile, err := vfs.WriteFile(ctx, sp.Slug, "payroll/comp-2026.md", []byte("# Executive Payroll\nTop secret salary table."), "text/markdown", owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile(payroll): %v", err)
	}

	// Restrict `payroll` folder strictly to Alice (Bob is a Space member but denied PathACL!).
	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFolder,
		TargetPath: "payroll",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{{
			SubjectType: kb.ACLSubjectUser,
			SubjectID:   alice.User.ID,
			Effect:      kb.ACLEffectAllow,
			Permission:  kb.ACLPermRead,
		}},
	}); err != nil {
		t.Fatalf("UpsertACLPolicy: %v", err)
	}

	vfsFileURI := "fdb://" + sp.Slug + "/vfs/file/" + payrollFile.ID
	extAliceURI := "fdb://" + sp.Slug + "/kb_connector/doc/ext-alice-only"

	chunkIdx := &spyACLChunkIndex{
		searchHits: []contracts.ChunkSearchHit{
			{
				ID:             "hit-ext-alice",
				SpaceID:        sp.ID,
				SourceProvider: "feishu_docs",
				SourceKind:     "doc",
				SourceURI:      extAliceURI,
				HeadingPath:    "Alice External Roadmap",
				Content:        "Confidential external Feishu doc for Alice only.",
				AnchorMeta: map[string]any{
					"allowed_principals": []string{"user:" + alice.User.ID},
				},
				Score: 0.92,
			},
		},
		byURI: map[string]contracts.ChunkRecord{
			vfsFileURI: {
				SpaceID:        sp.ID,
				SourceProvider: "vfs",
				SourceKind:     "file",
				SourceURI:      vfsFileURI,
				Content:        "Top secret salary table.",
				AnchorMeta: map[string]any{
					"file_id":  payrollFile.ID,
					"rel_path": "payroll/comp-2026.md",
				},
			},
			extAliceURI: {
				SpaceID:        sp.ID,
				SourceProvider: "feishu_docs",
				SourceKind:     "doc",
				SourceURI:      extAliceURI,
				Content:        "Confidential external Feishu doc for Alice only.",
				AnchorMeta: map[string]any{
					"allowed_principals": []string{"user:" + alice.User.ID},
				},
			},
		},
	}

	// 1. KBSearchProvider MUST populate AllowedPrincipals and drop Alice-only external connector hits when Bob searches!
	kbSearchSvc := kb.NewSearchServiceWithIndex(k.Pool, chunkIdx)
	searchProv := &KBSearchProvider{
		KBSearch: kbSearchSvc,
		VFS:      vfs,
	}
	searchCtx := WithSearchScope(ctx, &SearchScope{
		AllowedSpaceIDs: []string{sp.ID},
		SpaceByID:       map[string]storage.Space{sp.ID: sp},
		SpaceBySlug:     map[string]storage.Space{sp.Slug: sp},
		OrgID:           k.Org.ID,
		PerTypeLimit:    10,
	})

	bobPrincipal := extsdk.Principal{OrgID: k.Org.ID, UserID: bob.User.ID, Role: string(bob.User.Role)}
	alicePrincipal := extsdk.Principal{OrgID: k.Org.ID, UserID: alice.User.ID, Role: string(alice.User.Role)}

	bobResp, err := searchProv.Search(searchCtx, bobPrincipal, extsdk.SearchQuery{Query: "Confidential", Limit: 5})
	if err != nil {
		t.Fatalf("KBSearchProvider.Search(bob): %v", err)
	}
	if len(chunkIdx.lastSearchQuery.AllowedPrincipals) == 0 {
		t.Fatalf("expected non-empty AllowedPrincipals pushed to ChunkIndexStore")
	}
	if len(bobResp.Hits) != 0 {
		t.Fatalf("ACL LEAK: Bob received Alice-only external connector hit: %+v", bobResp.Hits)
	}

	aliceResp, err := searchProv.Search(searchCtx, alicePrincipal, extsdk.SearchQuery{Query: "Confidential", Limit: 5})
	if err != nil {
		t.Fatalf("KBSearchProvider.Search(alice): %v", err)
	}
	if len(aliceResp.Hits) != 1 || aliceResp.Hits[0].URI != extAliceURI {
		t.Fatalf("expected Alice to see her authorized external hit, got %+v", aliceResp.Hits)
	}

	// 2. Cordis Resolver chain: VFSFileResolver + wildcard DocumentChunkFallbackResolver (even without VFS wired, matching register.go)!
	// When Bob resolves `fdb://<space>/vfs/file/<payrollFile.ID>`, VFSFileResolver hides existence (Anti-IDOR) AND
	// DocumentChunkFallbackResolver MUST refuse to fall back on "vfs"/"kb" URIs (`res == nil`, zero leak!).
	c := extruntime.NewContainer()
	scope := c.RootScope().ForkPlugin("plugin:kb-w0b", kb.ModuleSlug, extsdk.ScopeLevelHost, nil)
	scope.RegisterResolver([]string{"vfs", "kb"}, &VFSFileResolver{Store: k.Store, VFS: vfs})
	scope.RegisterResolver(nil, &DocumentChunkFallbackResolver{
		Store:      k.Store,
		ChunkIndex: chunkIdx,
	})

	parsedVFSURI, _ := extsdk.ParseURI(vfsFileURI)
	bobCtx := auth.WithPrincipal(ctx, auth.Principal{Org: k.Org, User: bob.User})
	if res, _ := c.Resolvers().Resolve(bobCtx, bobPrincipal, parsedVFSURI); res != nil {
		t.Fatalf("ACL BYPASS: Bob resolved restricted VFS file via DocumentChunkFallbackResolver! res=%+v", res)
	}

	// 3. Bob resolving external connector URI directly via DocumentChunkFallbackResolver MUST also fail closed!
	parsedExtURI, _ := extsdk.ParseURI(extAliceURI)
	if res, rErr := c.Resolvers().Resolve(bobCtx, bobPrincipal, parsedExtURI); !errors.Is(rErr, contracts.ErrSynergyForbidden) || res != nil {
		t.Fatalf("ACL BYPASS: Bob resolved Alice-only external chunk via DocumentChunkFallbackResolver! res=%+v err=%v", res, rErr)
	}

	// Alice can resolve both!
	aliceCtx := auth.WithPrincipal(ctx, auth.Principal{Org: k.Org, User: alice.User})
	if res, rErr := c.Resolvers().Resolve(aliceCtx, alicePrincipal, parsedVFSURI); rErr != nil || res == nil {
		t.Fatalf("expected Alice allowed to resolve restricted VFS file, res=%+v err=%v", res, rErr)
	}
	if res, rErr := c.Resolvers().Resolve(aliceCtx, alicePrincipal, parsedExtURI); rErr != nil || res == nil {
		t.Fatalf("expected Alice allowed to resolve external chunk, res=%+v err=%v", res, rErr)
	}
}
