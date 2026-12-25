package kb

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func setupPortalTestVFS(t *testing.T) (*testkernel.TestKernel, *VFSService) {
	t.Helper()
	tk := testkernel.NewTestKernel(t)
	plg := NewPlugin(PluginConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		Store:     tk.Store,
		BlobStore: tk.BlobStore,
		EventBus:  tk.EventBus,
		Approvals: tk.Approvals,
		Auth:      tk.Auth,
	})
	tk.MountPlugin(t, plg)
	return tk, plg.VFS()
}

func TestSanitizePortalMarkdown_RewritesVisibleAndStripsUnauthorizedLinks(t *testing.T) {
	visibleGuideID := uuid.NewString()
	secretFileID := uuid.NewString()
	otherSpaceSlug := "finance-internal-99"
	mySpaceSlug := "sales-internal-slug"

	lctx := portalLinkContext{
		SpaceSlug:      mySpaceSlug,
		RootFolderPath: "external-pack",
		BySpacePath: map[string]portalVisibleDoc{
			"external-pack/README.md": {
				FileID:        uuid.NewString(),
				SpaceRelPath:  "external-pack/README.md",
				PortalRelPath: "README.md",
				Title:         "Welcome Guide",
			},
			"external-pack/guides/pricing.md": {
				FileID:        visibleGuideID,
				SpaceRelPath:  "external-pack/guides/pricing.md",
				PortalRelPath: "guides/pricing.md",
				Title:         "Pricing Handbook",
			},
		},
		BySpacePathLow: map[string]portalVisibleDoc{
			"external-pack/readme.md": {
				FileID:        uuid.NewString(),
				SpaceRelPath:  "external-pack/README.md",
				PortalRelPath: "README.md",
				Title:         "Welcome Guide",
			},
			"external-pack/guides/pricing.md": {
				FileID:        visibleGuideID,
				SpaceRelPath:  "external-pack/guides/pricing.md",
				PortalRelPath: "guides/pricing.md",
				Title:         "Pricing Handbook",
			},
		},
		ByFileID: map[string]portalVisibleDoc{
			strings.ToLower(visibleGuideID): {
				FileID:        visibleGuideID,
				SpaceRelPath:  "external-pack/guides/pricing.md",
				PortalRelPath: "guides/pricing.md",
				Title:         "Pricing Handbook",
			},
		},
	}

	input := strings.Join([]string{
		"# Overview",
		"1. Visible wiki: [[guides/pricing|标准报价]]",
		"2. Visible fdb UUID: [查看报价](fdb://" + mySpaceSlug + "/vfs/file/" + visibleGuideID + "#tier1)",
		"3. Visible relative: [报价表](./guides/pricing.md)",
		"4. Restricted wiki: [[secret/salary.md|高管薪酬]]",
		"5. Out-of-scope relative: [内部底价](../internal-only/floor-price.md)",
		"6. Cross-space fdb: [财务机密](fdb://" + otherSpaceSlug + "/vfs/file/" + secretFileID + ")",
		"7. Bare fdb in prose: fdb://" + mySpaceSlug + "/vfs/file/" + secretFileID,
		"8. Bare fdb in inline code: `fdb://" + mySpaceSlug + "/vfs/file/" + secretFileID + "`",
		"9. External allowed: [FDBase](https://fdbase.com)",
		"10. Spoofed portal-doc link: [偷看](#portal-doc/../secret/salary.md)",
		"11. Nested image link bypass: [![banner](img.png)](../secret/salary.md)",
		"12. Bare UUID wiki-link: [[" + secretFileID + "]] and [[" + secretFileID + ".md]]",
		"```",
		"fdb://" + mySpaceSlug + "/vfs/file/" + secretFileID,
		"```",
		"[ref-secret]: fdb://" + mySpaceSlug + "/vfs/file/" + secretFileID,
		"[ref-ok]: ./guides/pricing.md",
	}, "\n")

	got := sanitizePortalMarkdown(input, "external-pack/README.md", lctx)

	for _, want := range []string{
		"[标准报价](#portal-doc/guides/pricing.md)",
		"[查看报价](#portal-doc/guides/pricing.md#tier1)",
		"[报价表](#portal-doc/guides/pricing.md)",
		"[FDBase](https://fdbase.com)",
		"[ref-ok]: #portal-doc/guides/pricing.md",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected sanitized markdown to contain %q, got:\n%s", want, got)
		}
	}

	for _, wantText := range []string{
		"4. Restricted wiki: 高管薪酬",
		"5. Out-of-scope relative: 内部底价",
		"6. Cross-space fdb: 财务机密",
		"10. Spoofed portal-doc link: 偷看",
		"11. Nested image link bypass: banner",
	} {
		if !strings.Contains(got, wantText) {
			t.Fatalf("expected sanitized markdown to keep safe label %q, got:\n%s", wantText, got)
		}
	}

	for _, forbidden := range []string{
		"fdb://",
		mySpaceSlug,
		otherSpaceSlug,
		secretFileID,
		visibleGuideID,
		"internal-only",
		"floor-price.md",
		"secret/salary.md",
		"img.png",
		"[[",
		"]]",
	} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("SECURITY LOCK #4 VIOLATION: leaked %q in sanitized markdown:\n%s", forbidden, got)
		}
	}
}

func TestPortalService_ZeroLeakAndCRUD(t *testing.T) {
	ctx := context.Background()
	tk, vfs := setupPortalTestVFS(t)

	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:       tk.Org.ID,
		OwnerID:     tk.Owner.User.ID,
		Slug:        "portal-svc-secret-slug-" + uuid.NewString()[:6],
		Name:        "对外产品知识馆",
		Description: "公开产品说明",
		Kind:        "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	ownerCaller := CallerIdentity{UserID: tk.Owner.User.ID, Role: "owner"}
	falseVal := false
	publishDirect := func(relPath string) {
		t.Helper()
		if _, err := vfs.PublishDocument(ctx, sp.Slug, tk.Owner.User.ID, PublishDocInput{
			Path:          relPath,
			PublishPolicy: PublishPolicyDirect,
		}); err != nil {
			t.Fatalf("publish %s: %v", relPath, err)
		}
	}

	_, _ = vfs.CreateFolder(ctx, sp.Slug, "public")
	_, _ = vfs.CreateFolder(ctx, sp.Slug, "hidden-dir")
	_, _ = vfs.CreateFolder(ctx, sp.Slug, "restricted-dir")

	if _, err := vfs.PatchFolderMeta(ctx, sp.Slug, PatchFolderMetaInput{
		Path:          "hidden-dir",
		PortalVisible: &falseVal,
	}, ownerCaller, ACLPermAdmin); err != nil {
		t.Fatalf("hide folder: %v", err)
	}

	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, UpsertACLPolicyInput{
		TargetKind: ACLTargetFolder,
		TargetPath: "restricted-dir",
		Mode:       ACLModeRestricted,
		Entries: []ACLEntry{
			{SubjectType: ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: ACLEffectAllow, Permission: ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("restrict folder: %v", err)
	}

	// 1. Published doc v1, then edited as unpublished candidate v2.
	if _, err := vfs.WriteFile(ctx, sp.Slug, "public/guide.md", []byte("# 产品指南\n\n公开正式版内容 PUB_TOKEN_ALPHA\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write guide v1: %v", err)
	}
	publishDirect("public/guide.md")
	if _, err := vfs.WriteFile(ctx, sp.Slug, "public/guide.md", []byte("# 产品指南\n\n未发布草稿 CANDIDATE_DRAFT_LEAK\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write guide v2 draft: %v", err)
	}

	// 2. Never-published draft doc.
	if _, err := vfs.WriteFile(ctx, sp.Slug, "public/unreleased.md", []byte("# 未发布\nUNPUBLISHED_SECRET_111\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write unreleased: %v", err)
	}

	// 3. Deprecated doc (published then deprecated).
	if _, err := vfs.WriteFile(ctx, sp.Slug, "public/old.md", []byte("# 废弃制度\nDEPRECATED_SECRET_222\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write old: %v", err)
	}
	publishDirect("public/old.md")
	if _, err := vfs.DeprecateDocument(ctx, sp.Slug, tk.Owner.User.ID, DeprecateDocInput{
		Path:            "public/old.md",
		TargetStatus:    LifecycleDeprecated,
		Reason:          "superseded",
		RequireApproval: &falseVal,
	}); err != nil {
		t.Fatalf("deprecate old: %v", err)
	}

	// 4. Published doc inside hidden-dir (portal_visible=false).
	if _, err := vfs.WriteFile(ctx, sp.Slug, "hidden-dir/internal.md", []byte("# 内部可见\nHIDDEN_DIR_SECRET_333\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write hidden doc: %v", err)
	}
	publishDirect("hidden-dir/internal.md")

	// 5. Published doc inside restricted-dir (ACL restricted).
	if _, err := vfs.WriteFile(ctx, sp.Slug, "restricted-dir/salary.md", []byte("# 薪资\nRESTRICTED_SECRET_444\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write restricted doc: %v", err)
	}
	publishDirect("restricted-dir/salary.md")

	// 6. Published raw_archive markdown file (must never leak).
	rawArch, err := vfs.WriteFile(ctx, sp.Slug, "public/raw-source.md", []byte("# 原件\nRAW_ARCHIVE_SECRET_555\n"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("write raw archive: %v", err)
	}
	publishDirect("public/raw-source.md")
	if _, err := tk.Pool.Exec(ctx, `UPDATE space_files SET source_role = 'raw_archive' WHERE id = $1::uuid`, rawArch.ID); err != nil {
		t.Fatalf("mark raw_archive: %v", err)
	}

	// Creating portal on restricted or hidden folder must fail.
	if _, err := vfs.CreatePortalLink(ctx, sp.Slug, CreatePortalLinkInput{
		TargetType: PortalTargetFolder,
		TargetPath: "restricted-dir",
	}, tk.Owner.User.ID); !errors.Is(err, ErrACLForbidden) {
		t.Fatalf("expected ErrACLForbidden creating portal on restricted folder, got %v", err)
	}
	if _, err := vfs.CreatePortalLink(ctx, sp.Slug, CreatePortalLinkInput{
		TargetType: PortalTargetFolder,
		TargetPath: "hidden-dir",
	}, tk.Owner.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput creating portal on hidden folder, got %v", err)
	}

	// Create space-wide password-protected portal.
	created, err := vfs.CreatePortalLink(ctx, sp.Slug, CreatePortalLinkInput{
		TargetType: PortalTargetSpace,
		Title:      "客户帮助中心",
		Password:   "PortalPass!2026",
	}, tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("create space portal: %v", err)
	}
	if created.Token == "" || !created.Portal.HasPassword {
		t.Fatalf("expected non-empty one-time token and has_password=true, got %+v", created)
	}

	// Verify DB never stores plaintext password or plaintext token.
	var storedPW string
	if err := tk.Pool.QueryRow(ctx, `SELECT COALESCE(password_hash, '') FROM share_links WHERE id = $1::uuid`, created.Portal.ID).Scan(&storedPW); err != nil {
		t.Fatalf("query stored password_hash: %v", err)
	}
	if storedPW == "PortalPass!2026" || !strings.HasPrefix(storedPW, "$2") {
		t.Fatalf("expected bcrypt hash in DB, got %q", storedPW)
	}

	resolved, err := vfs.ResolvePortalLinkByToken(ctx, created.Token)
	if err != nil {
		t.Fatalf("resolve portal by token: %v", err)
	}
	if err := VerifyPortalPassword(resolved, "wrong"); !errors.Is(err, ErrPortalInvalidPassword) {
		t.Fatalf("expected ErrPortalInvalidPassword, got %v", err)
	}
	if err := VerifyPortalPassword(resolved, "PortalPass!2026"); err != nil {
		t.Fatalf("expected valid password verification, got %v", err)
	}

	// Tree must ONLY contain public/guide.md (total_docs == 1).
	tree, err := vfs.GetPortalTree(ctx, resolved, "")
	if err != nil {
		t.Fatalf("get portal tree: %v", err)
	}
	if tree.TotalDocs != 1 || tree.DefaultDocPath != "public/guide.md" {
		t.Fatalf("expected exactly 1 visible published doc (public/guide.md), got total=%d default=%q nodes=%+v", tree.TotalDocs, tree.DefaultDocPath, tree.Nodes)
	}

	// Reading public/guide.md must return published v1 content, NEVER v2 candidate draft!
	doc, err := vfs.GetPortalDoc(ctx, resolved, "public/guide.md")
	if err != nil {
		t.Fatalf("get portal doc: %v", err)
	}
	if doc.PublishedVersionNo != 1 || !strings.Contains(doc.ContentMD, "PUB_TOKEN_ALPHA") {
		t.Fatalf("expected published v1 content, got %+v", doc)
	}
	if strings.Contains(doc.ContentMD, "CANDIDATE_DRAFT_LEAK") {
		t.Fatalf("SECURITY LOCK #1 VIOLATION: candidate draft leaked into portal doc")
	}

	// All unauthorized paths must return ErrPortalDocNotFound.
	for _, badPath := range []string{
		"public/unreleased.md",
		"public/old.md",
		"hidden-dir/internal.md",
		"restricted-dir/salary.md",
		"public/raw-source.md",
		"../restricted-dir/salary.md",
		"/public/guide.md",
	} {
		if _, err := vfs.GetPortalDoc(ctx, resolved, badPath); !errors.Is(err, ErrPortalDocNotFound) {
			t.Fatalf("expected ErrPortalDocNotFound for %q, got %v", badPath, err)
		}
	}

	// Zero-token PG17 FTS search: finds published v1, finds ZERO secrets.
	hitTree, err := vfs.GetPortalTree(ctx, resolved, "PUB_TOKEN_ALPHA")
	if err != nil {
		t.Fatalf("portal FTS search: %v", err)
	}
	if len(hitTree.SearchHits) != 1 || hitTree.SearchHits[0].Path != "public/guide.md" {
		t.Fatalf("expected 1 search hit for public/guide.md, got %+v", hitTree.SearchHits)
	}
	for _, secretQuery := range []string{
		"CANDIDATE_DRAFT_LEAK",
		"UNPUBLISHED_SECRET_111",
		"DEPRECATED_SECRET_222",
		"HIDDEN_DIR_SECRET_333",
		"RESTRICTED_SECRET_444",
		"RAW_ARCHIVE_SECRET_555",
	} {
		leakTree, err := vfs.GetPortalTree(ctx, resolved, secretQuery)
		if err != nil {
			t.Fatalf("portal FTS secret search %q: %v", secretQuery, err)
		}
		if len(leakTree.SearchHits) != 0 {
			t.Fatalf("SECURITY FTS LEAK for %q: got %+v", secretQuery, leakTree.SearchHits)
		}
	}
}
