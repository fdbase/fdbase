package providers

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/compose/synergy"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubKBPathACL struct {
	denyFileIDs map[string]map[string]bool // fileID -> deniedUserID -> true
	denyPaths   map[string]map[string]bool // relPath -> deniedUserID -> true
}

func (s *stubKBPathACL) CheckPathRead(_ context.Context, _, callerUserID, _, relPath, fileID string) error {
	if m := s.denyFileIDs[fileID]; m != nil && m[callerUserID] {
		return contracts.ErrSynergyForbidden
	}
	if m := s.denyPaths[relPath]; m != nil && m[callerUserID] {
		return contracts.ErrSynergyForbidden
	}
	return nil
}

type stubKBCollectionLookup struct {
	items map[string]*contracts.KBCollectionRef
}

func (s *stubKBCollectionLookup) LookupKBCollection(_ context.Context, _, termOrFolderID string) (*contracts.KBCollectionRef, bool, error) {
	item, ok := s.items[termOrFolderID]
	return item, ok, nil
}

type stubKBGapLookup struct {
	items map[string]*contracts.KBGapRef
}

func (s *stubKBGapLookup) LookupKBGap(_ context.Context, _, gapID string) (*contracts.KBGapRef, bool, error) {
	item, ok := s.items[gapID]
	return item, ok, nil
}

func TestKBDocAndAgentProfileResolvers_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	owner := k.Owner
	memberA := k.CreateUser(t, "syn1mema", "syn1mema@test.local", "Syn1MemA!2026", auth.RoleMember)
	outsider := k.CreateUser(t, "syn1out", "syn1out@test.local", "Syn1Out!2026", auth.RoleMember)

	spaceA := k.CreateSpace(t, "syn1-trade", "Trade Ops")
	spaceB := k.CreateSpace(t, "syn1-secret", "Secret Ops")
	k.GrantSpaceAccess(t, spaceA.Slug, memberA.User.ID, auth.PermRead)
	k.GrantSpaceAccess(t, spaceB.Slug, outsider.User.ID, auth.PermRead)

	// Boot KB VFS and write files & folders in Space A and Space B.
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir: k.DataDir,
		Pool:    k.Pool,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	if _, err := vfs.CreateFolder(ctx, spaceA.Slug, "sops"); err != nil {
		t.Fatalf("CreateFolder(sops): %v", err)
	}
	fileA, err := vfs.WriteFile(ctx, spaceA.Slug, "sops/margin-redline.md", []byte("# Margin Redline\nMinimum gross margin is 15%."), "text/markdown", owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile(spaceA): %v", err)
	}
	restrictedA, err := vfs.WriteFile(ctx, spaceA.Slug, "restricted/exec-comp.md", []byte("# Executive Compensation\nConfidential."), "text/markdown", owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile(restrictedA): %v", err)
	}
	fileB, err := vfs.WriteFile(ctx, spaceB.Slug, "secret/plan.md", []byte("# Space B Secret\nTop secret."), "text/markdown", owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile(spaceB): %v", err)
	}

	// Boot mod-agent-rooms and create space-A, space-B, and org-wide profiles.
	arMod := agentrooms.NewModule(k.Pool)
	if err := arMod.Init(ctx, nil); err != nil {
		t.Fatalf("agentrooms.Init: %v", err)
	}
	arSvc := arMod.Service()

	agentA, err := arSvc.CreateProfile(ctx, agentrooms.CreateProfileInput{
		OrgID:     k.Org.ID,
		SpaceID:   spaceA.ID,
		Slug:      "quote-specialist",
		Name:      "报价专员",
		Kind:      agentrooms.AgentKindInternal,
		Engine:    agentrooms.EnginePi,
		PersonaMD: "Specialist for export quote compliance and margin review.",
		CreatedBy: owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProfile(agentA): %v", err)
	}
	agentB, err := arSvc.CreateProfile(ctx, agentrooms.CreateProfileInput{
		OrgID:     k.Org.ID,
		SpaceID:   spaceB.ID,
		Slug:      "secret-auditor",
		Name:      "机密审计员",
		Kind:      agentrooms.AgentKindInternal,
		Engine:    agentrooms.EnginePi,
		PersonaMD: "Space B confidential agent.",
		CreatedBy: owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProfile(agentB): %v", err)
	}
	agentOrg, err := arSvc.CreateProfile(ctx, agentrooms.CreateProfileInput{
		OrgID:     k.Org.ID,
		Slug:      "org-helper",
		Name:      "通用助手",
		Kind:      agentrooms.AgentKindInternal,
		Engine:    agentrooms.EnginePi,
		PersonaMD: "Organization-wide helper.",
		CreatedBy: owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProfile(agentOrg): %v", err)
	}

	// Mount resolvers into a Cordis Container with dynamic SPI injection for PathACL / Collection / Gap.
	c := extruntime.NewContainer()
	kbScope := c.RootScope().ForkPlugin("plugin:kb", kb.ModuleSlug, extsdk.ScopeLevelHost, nil)
	kbScope.RegisterResolver([]string{"vfs", "kb"}, &VFSFileResolver{Store: k.Store, VFS: vfs})
	RegisterKBDocResolverInScope(kbScope, k.Store, k.Auth, vfs)

	arScope := c.RootScope().ForkPlugin("plugin:agentrooms", agentrooms.ModuleSlug, extsdk.ScopeLevelHost, nil)
	arScope.RegisterResolver([]string{"agentrooms", "ext:agentrooms"}, &AgentProfileResolver{
		Store:      k.Store,
		Auth:       k.Auth,
		AgentRooms: arSvc,
	})

	aclStub := &stubKBPathACL{
		denyFileIDs: map[string]map[string]bool{
			restrictedA.ID: {memberA.User.ID: true},
			"gap-secret":   {memberA.User.ID: true},
		},
		denyPaths: map[string]map[string]bool{
			"restricted/exec-comp.md": {memberA.User.ID: true},
			"restricted":              {memberA.User.ID: true},
		},
	}
	colStub := &stubKBCollectionLookup{
		items: map[string]*contracts.KBCollectionRef{
			"incoterms-sops": {
				ID:          "term-1",
				SpaceID:     spaceA.ID,
				Slug:        "incoterms-sops",
				Name:        "Incoterms SOPs",
				RelPath:     "sops",
				Kind:        "taxonomy",
				Description: "Official Incoterms 2020 margin policies.",
				ACLLevel:    "space",
				DocCount:    3,
			},
			"restricted-col": {
				ID:       "term-r",
				SpaceID:  spaceA.ID,
				Slug:     "restricted-col",
				Name:     "Restricted Exec",
				RelPath:  "restricted",
				Kind:     "taxonomy",
				ACLLevel: "restricted",
			},
			"space-b-col": {
				ID:      "term-b",
				SpaceID: spaceB.ID,
				Slug:    "space-b-col",
				Name:    "Secret B Collection",
				Kind:    "taxonomy",
			},
		},
	}
	gapStub := &stubKBGapLookup{
		items: map[string]*contracts.KBGapRef{
			"gap-1": {
				ID:        "gap-1",
				SpaceID:   spaceA.ID,
				Query:     "DDP customs duty calculation",
				Topic:     "DDP Tariff Gap",
				Status:    "open",
				MissCount: 5,
				OwnerID:   owner.User.ID,
				Summary:   "Missing SOP for DDP tariff breakdown.",
				ACLLevel:  "space",
			},
			"gap-secret": {
				ID:       "gap-secret",
				SpaceID:  spaceA.ID,
				Query:    "exec bonus formula",
				Topic:    "Exec Gap",
				RelPath:  "restricted",
				ACLLevel: "restricted",
			},
			"gap-b": {
				ID:      "gap-b",
				SpaceID: spaceB.ID,
				Query:   "space B gap",
				Topic:   "Space B Gap",
			},
		},
	}

	extruntime.Provide(c.RootScope(), synergy.CapKBPathACLChecker, contracts.KBPathACLChecker(aclStub))
	extruntime.Provide(c.RootScope(), synergy.CapKBCollectionLookup, contracts.KBCollectionLookup(colStub))
	extruntime.Provide(c.RootScope(), synergy.CapKBGapLookup, contracts.KBGapLookup(gapStub))

	rr := c.Resolvers()
	ownerCtx := actorCtx(owner, k.Org)
	memberACtx := actorCtx(memberA, k.Org)
	outsiderCtx := actorCtx(outsider, k.Org)
	memberPrincipal := extsdk.Principal{UserID: memberA.User.ID, OrgID: k.Org.ID, Role: memberA.User.Role}
	ownerPrincipal := extsdk.Principal{UserID: owner.User.ID, OrgID: k.Org.ID, Role: owner.User.Role}
	outsiderPrincipal := extsdk.Principal{UserID: outsider.User.ID, OrgID: k.Org.ID, Role: outsider.User.Role}

	// 1. Positive: kb/doc/<file_id> with #v2 and #sec-margin-redline anchors, plus coexistence with vfs/file/<file_id>.
	t.Run("kb_doc_positive_and_vfs_coexistence", func(t *testing.T) {
		uDocV2, err := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/" + fileA.ID + "#v2")
		if err != nil {
			t.Fatalf("ParseURI(kb/doc#v2): %v", err)
		}
		res, err := rr.Resolve(memberACtx, memberPrincipal, uDocV2)
		if err != nil || res == nil {
			t.Fatalf("Resolve(kb/doc#v2) = (%+v, %v)", res, err)
		}
		if res.Kind != "doc" || res.Provider != "kb" || res.Metadata["file_id"] != fileA.ID || res.Metadata["version_no"] != 2 {
			t.Fatalf("unexpected kb/doc#v2 result: %+v", res)
		}

		uDocSec, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/" + fileA.ID + "#sec-margin-redline")
		resSec, err := rr.Resolve(memberACtx, memberPrincipal, uDocSec)
		if err != nil || resSec == nil || resSec.Metadata["section_slug"] != "margin-redline" {
			t.Fatalf("Resolve(kb/doc#sec) = (%+v, %v)", resSec, err)
		}

		// Coexistence with legacy vfs/file/<file_id>.
		uVFS, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/vfs/file/" + fileA.ID)
		resVFS, err := rr.Resolve(memberACtx, memberPrincipal, uVFS)
		if err != nil || resVFS == nil || resVFS.Kind != "file" || resVFS.Metadata["file_id"] != fileA.ID {
			t.Fatalf("Resolve(vfs/file) coexistence failed: (%+v, %v)", resVFS, err)
		}
	})

	// 2. Positive: kb/collection/<term_or_folder_id> (both taxonomy lookup & VFS folder fallback) and kb/gap/<gap_id>.
	t.Run("kb_collection_and_gap_positive", func(t *testing.T) {
		uTax, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/collection/incoterms-sops")
		resTax, err := rr.Resolve(memberACtx, memberPrincipal, uTax)
		if err != nil || resTax == nil || resTax.Kind != "collection" || resTax.Title != "Incoterms SOPs" {
			t.Fatalf("Resolve(kb/collection taxonomy) = (%+v, %v)", resTax, err)
		}

		// Folder fallback via VFS ("sops" folder created above).
		uFolder, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/collection/sops")
		resFolder, err := rr.Resolve(memberACtx, memberPrincipal, uFolder)
		if err != nil || resFolder == nil || resFolder.Kind != "collection" || resFolder.Metadata["collection_kind"] != "folder" {
			t.Fatalf("Resolve(kb/collection folder) = (%+v, %v)", resFolder, err)
		}

		uGap, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/gap/gap-1")
		resGap, err := rr.Resolve(memberACtx, memberPrincipal, uGap)
		if err != nil || resGap == nil || resGap.Kind != "gap" || resGap.Title != "DDP Tariff Gap" || resGap.Metadata["miss_count"] != 5 {
			t.Fatalf("Resolve(kb/gap) = (%+v, %v)", resGap, err)
		}
	})

	// 3. Positive: agentrooms/agent/<slug> (space-scoped and org-wide).
	t.Run("agentrooms_positive", func(t *testing.T) {
		uAgent, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/agentrooms/agent/" + agentA.Slug)
		res, err := rr.Resolve(memberACtx, memberPrincipal, uAgent)
		if err != nil || res == nil || res.Kind != "agent" || res.Metadata["profile_id"] != agentA.ID {
			t.Fatalf("Resolve(agentA) = (%+v, %v)", res, err)
		}

		uOrgAgent, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/agentrooms/agent/" + agentOrg.Slug)
		resOrg, err := rr.Resolve(memberACtx, memberPrincipal, uOrgAgent)
		if err != nil || resOrg == nil || resOrg.Metadata["org_wide"] != true {
			t.Fatalf("Resolve(org-helper) = (%+v, %v)", resOrg, err)
		}
	})

	// 4. Negative: Space ACL ∩ PathACL isolation (restricted doc/collection/gap -> 403 for unauthorized member, OK for owner).
	t.Run("space_acl_and_path_acl_isolation", func(t *testing.T) {
		uRestricted, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/" + restrictedA.ID)
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uRestricted); !errors.Is(err, contracts.ErrSynergyForbidden) || res != nil {
			t.Fatalf("restricted doc must deny unauthorized member with ErrSynergyForbidden: res=%+v err=%v", res, err)
		}
		if res, err := rr.Resolve(ownerCtx, ownerPrincipal, uRestricted); err != nil || res == nil || res.Metadata["file_id"] != restrictedA.ID {
			t.Fatalf("owner should resolve restricted doc: res=%+v err=%v", res, err)
		}

		// Restricted collection & gap denied to memberA.
		uRCol, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/collection/restricted-col")
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uRCol); !errors.Is(err, contracts.ErrSynergyForbidden) || res != nil {
			t.Fatalf("restricted collection must deny unauthorized member: res=%+v err=%v", res, err)
		}
		uRGap, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/gap/gap-secret")
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uRGap); !errors.Is(err, contracts.ErrSynergyForbidden) || res != nil {
			t.Fatalf("restricted gap must deny unauthorized member: res=%+v err=%v", res, err)
		}

		// Outsider with NO Space A access MUST get auth.ErrForbidden on kb/doc, kb/collection, kb/gap, and agentrooms/agent.
		uDocA, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/" + fileA.ID)
		if res, err := rr.Resolve(outsiderCtx, outsiderPrincipal, uDocA); !errors.Is(err, auth.ErrForbidden) || res != nil {
			t.Fatalf("outsider must get auth.ErrForbidden on spaceA kb/doc: res=%+v err=%v", res, err)
		}
		uAgentA, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/agentrooms/agent/" + agentA.Slug)
		if res, err := rr.Resolve(outsiderCtx, outsiderPrincipal, uAgentA); !errors.Is(err, auth.ErrForbidden) || res != nil {
			t.Fatalf("outsider must get auth.ErrForbidden on spaceA agent: res=%+v err=%v", res, err)
		}
	})

	// 5. Negative: Cross-space IDOR rejection (Space B resources addressed under Space A URI, or mismatched ResolveScope).
	t.Run("cross_space_idor_rejected", func(t *testing.T) {
		uCrossDoc, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/" + fileB.ID)
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uCrossDoc); !errors.Is(err, extruntime.ErrResolverNotFound) || res != nil {
			t.Fatalf("cross-space kb/doc IDOR must not resolve: res=%+v err=%v", res, err)
		}

		uCrossCol, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/collection/space-b-col")
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uCrossCol); !errors.Is(err, extruntime.ErrResolverNotFound) || res != nil {
			t.Fatalf("cross-space kb/collection IDOR must not resolve: res=%+v err=%v", res, err)
		}

		uCrossGap, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/gap/gap-b")
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uCrossGap); !errors.Is(err, extruntime.ErrResolverNotFound) || res != nil {
			t.Fatalf("cross-space kb/gap IDOR must not resolve: res=%+v err=%v", res, err)
		}

		uCrossAgent, _ := extsdk.ParseURI("fdb://" + spaceA.Slug + "/agentrooms/agent/" + agentB.Slug)
		if res, err := rr.Resolve(memberACtx, memberPrincipal, uCrossAgent); !errors.Is(err, extruntime.ErrResolverNotFound) || res != nil {
			t.Fatalf("cross-space agent IDOR must not resolve: res=%+v err=%v", res, err)
		}

		// Forged ResolveScope pointing to spaceA while URI asks for spaceB -> memberA must be denied with auth.ErrForbidden!
		forgedCtx := WithResolveScope(memberACtx, &ResolveScope{Space: spaceA, OrgID: k.Org.ID})
		uSpaceBDoc, _ := extsdk.ParseURI("fdb://" + spaceB.Slug + "/kb/doc/" + fileB.ID)
		if res, err := rr.Resolve(forgedCtx, memberPrincipal, uSpaceBDoc); !errors.Is(err, auth.ErrForbidden) || res != nil {
			t.Fatalf("mismatched ResolveScope must enforce Space B ACL: res=%+v err=%v", res, err)
		}
	})

	// 6. Negative: Path traversal & malformed anchor rejected even if caller bypasses ParseURI.
	t.Run("path_traversal_and_bad_anchor_rejected", func(t *testing.T) {
		kbRes := &KBDocResolver{Store: k.Store, Auth: k.Auth, VFS: vfs}
		arRes := &AgentProfileResolver{Store: k.Store, Auth: k.Auth, AgentRooms: arSvc}

		traversalURIs := []extsdk.ResourceURI{
			{Space: spaceA.Slug, Provider: "kb", Kind: "doc", ResourceID: "../secret/plan.md"},
			{Space: spaceA.Slug, Provider: "kb", Kind: "doc", ResourceID: "%2e%2e/secret"},
			{Space: spaceA.Slug, Provider: "kb", Kind: "collection", ResourceID: "sops/../../secret"},
			{Space: spaceA.Slug, Provider: "kb", Kind: "gap", ResourceID: ".."},
		}
		for _, u := range traversalURIs {
			res, err := kbRes.ResolveResource(ownerCtx, ownerPrincipal, u)
			if !errors.Is(err, storage.ErrInvalid) || res != nil {
				t.Errorf("expected ErrInvalid for traversal URI %+v, got res=%+v err=%v", u, res, err)
			}
		}

		badAnchorURI := extsdk.ResourceURI{Space: spaceA.Slug, Provider: "kb", Kind: "doc", ResourceID: fileA.ID, Anchor: "v0"}
		if res, err := kbRes.ResolveResource(ownerCtx, ownerPrincipal, badAnchorURI); !errors.Is(err, storage.ErrInvalid) || res != nil {
			t.Errorf("expected ErrInvalid for bad anchor #v0, got res=%+v err=%v", res, err)
		}

		badAgentURIs := []extsdk.ResourceURI{
			{Space: spaceA.Slug, Provider: "agentrooms", Kind: "agent", ResourceID: "../admin"},
			{Space: spaceA.Slug, Provider: "agentrooms", Kind: "agent", ResourceID: "a/b"},
		}
		for _, u := range badAgentURIs {
			res, err := arRes.ResolveResource(ownerCtx, ownerPrincipal, u)
			if !errors.Is(err, storage.ErrInvalid) || res != nil {
				t.Errorf("expected ErrInvalid for bad agent URI %+v, got res=%+v err=%v", u, res, err)
			}
		}

		// Also double-check ParseURI itself rejects traversal.
		if _, err := extsdk.ParseURI("fdb://" + spaceA.Slug + "/kb/doc/../secret"); err == nil || !strings.Contains(err.Error(), "traversal") {
			t.Errorf("ParseURI expected traversal error, got %v", err)
		}
	})
}
