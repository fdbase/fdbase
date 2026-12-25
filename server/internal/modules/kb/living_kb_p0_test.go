package kb_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestLivingKB_0003Migration_SchemaAndRootNoSelfLoop(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	// Re-running Migrate must be strictly idempotent.
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("second kb.Migrate failed: %v", err)
	}

	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:       tk.Org.ID,
		OwnerID:     tk.Owner.User.ID,
		Slug:        "living-root-" + uuid.NewString()[:6],
		Name:        "销售知识馆",
		Description: "华东区标准报价与合同手册",
		Kind:        "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	// Verify kb_proposals schema accepts quarantined status, origin_actor_id, evidence_uris, and defaults risk_level='high'.
	var propID, riskLevel string
	err = tk.Pool.QueryRow(ctx, `
		INSERT INTO kb_proposals (
			org_id, space_id, proposal_type, target_rel_path, title,
			evidence_uris, dedupe_fingerprint, status, origin_actor_id
		)
		VALUES ($1::uuid, $2::uuid, 'update_storefront', 'pricing/README.md', '更新报价导览',
		        '[{"uri":"fdb://sales/kb/doc/abc"}]'::jsonb, 'fp-1', 'quarantined', $3::uuid)
		RETURNING id::text, risk_level
	`, tk.Org.ID, sp.ID, tk.Owner.User.ID).Scan(&propID, &riskLevel)
	if err != nil {
		t.Fatalf("insert kb_proposals: %v", err)
	}
	if riskLevel != "high" {
		t.Fatalf("kb_proposals default risk_level = %q, want fail-closed 'high'", riskLevel)
	}

	// Verify share_links accepts target_type='space' (whole-space portal).
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO share_links (org_id, space_id, token_hash, target_type, target_id, created_by)
		VALUES ($1::uuid, $2::uuid, decode('0011223344556677', 'hex'), 'space', $2::uuid, $3::uuid)
	`, tk.Org.ID, sp.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("insert share_links target_type='space': %v", err)
	}

	// Write & publish a root README.md.
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "README.md", []byte("# 欢迎来到销售知识馆\n\n核心导览。\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write root README.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, tk.Owner.User.ID, kb.PublishDocInput{
		Path:          "README.md",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish root README.md: %v", err)
	}

	// GET root storefront must reuse spaces.name / spaces.description + root README.md.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET root storefront expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sf kb.FolderStorefront
	if err := json.Unmarshal(raw, &sf); err != nil {
		t.Fatalf("decode root storefront: %v", err)
	}
	if !sf.IsRoot || sf.FolderPath != "" || sf.DisplayTitle != "销售知识馆" || sf.Summary != "华东区标准报价与合同手册" {
		t.Fatalf("unexpected root storefront meta: %+v", sf)
	}
	if !sf.HasStorefront || !strings.Contains(sf.ContentMD, "欢迎来到销售知识馆") {
		t.Fatalf("expected root README.md storefront content, got has=%v content=%q", sf.HasStorefront, sf.ContentMD)
	}
	// Root README.md itself MUST NOT appear redundantly in handbooks.
	for _, h := range sf.Handbooks {
		if strings.EqualFold(h.RelPath, "README.md") {
			t.Fatalf("storefront README.md should be excluded from handbooks list: %+v", sf.Handbooks)
		}
	}

	// PATCH /folders/meta on space root ("", "/", ".") MUST return 400 INVALID_INPUT and NEVER insert rel_path='' row.
	for _, rootPath := range []string{"", "/", "."} {
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/folders/meta", map[string]any{
			"path":          rootPath,
			"display_title": "Should Fail",
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH /folders/meta path=%q expected 400, got %d: %s", rootPath, resp.StatusCode, raw)
		}
	}

	var rootRows int
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM space_folders WHERE space_id = $1::uuid AND rel_path = ''`, sp.ID).Scan(&rootRows); err != nil {
		t.Fatalf("count root space_folders: %v", err)
	}
	if rootRows != 0 {
		t.Fatalf("SECURITY/BUG: space_folders must NEVER contain rel_path='' root row, got %d", rootRows)
	}

	// Verify ListTreeChildren on root has no self-looping empty-path folder.
	tree, err := vfsPlugin.VFS().ListTreeChildren(ctx, sp.Slug, "", true)
	if err != nil {
		t.Fatalf("ListTreeChildren root: %v", err)
	}
	for _, e := range tree.Entries {
		if e.RelPath == "" {
			t.Fatalf("found self-looping empty rel_path entry in root tree: %+v", e)
		}
	}
}

func TestLivingKB_Storefront_ACL_Priority_And_DualTrackDraftIsolation(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:       tk.Org.ID,
		OwnerID:     tk.Owner.User.ID,
		Slug:        "living-sf-" + uuid.NewString()[:6],
		Name:        "运营知识馆",
		Description: "运营流程总览",
		Kind:        "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	writer := tk.CreateUser(t, "writer-"+uuid.NewString()[:6], "writer@example.com", "StrongPass!123", coreauth.RoleMember)
	reader := tk.CreateUser(t, "reader-"+uuid.NewString()[:6], "reader@example.com", "StrongPass!123", coreauth.RoleMember)
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, coreauth.PermWrite)
	tk.GrantSpaceAccess(t, sp.Slug, reader.User.ID, coreauth.PermRead)

	// Create folders: sales/, sales/public-sub/, sales/secret-sub/
	for _, dir := range []string{"sales", "sales/public-sub", "sales/secret-sub"} {
		if _, err := vfsPlugin.VFS().CreateFolder(ctx, sp.Slug, dir); err != nil {
			t.Fatalf("create folder %s: %v", dir, err)
		}
	}

	// Write & publish sales/README.md v1, then edit to v2 WIP draft (published_version_no=1 preserved!).
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/README.md", []byte("# 销售导览 v1\n\n正式报价规则。\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write sales/README.md v1: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, writer.User.ID, kb.PublishDocInput{
		Path:          "sales/README.md",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish sales/README.md v1: %v", err)
	}
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/README.md", []byte("# 销售导览 v2 WIP\n\n未发布草稿价格！\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write sales/README.md v2 draft: %v", err)
	}

	// Write published handbook, unpublished WIP handbook, published source file, and restricted secret file.
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/guide.md", []byte("# 折扣手册\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write guide.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, writer.User.ID, kb.PublishDocInput{
		Path:          "sales/guide.md",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish guide.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/wip-only.md", []byte("# 未发布草稿手册\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write wip-only.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/pricing.xlsx", []byte("fake-xlsx-bytes"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", writer.User.ID); err != nil {
		t.Fatalf("write pricing.xlsx: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, writer.User.ID, kb.PublishDocInput{
		Path:          "sales/pricing.xlsx",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish pricing.xlsx: %v", err)
	}
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/secret-margin.md", []byte("# 采购底价\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write secret-margin.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, tk.Owner.User.ID, kb.PublishDocInput{
		Path:          "sales/secret-margin.md",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish secret-margin.md: %v", err)
	}

	// Restrict sales/secret-sub and sales/secret-margin.md to owner only.
	for _, target := range []struct {
		kind string
		path string
	}{
		{kb.ACLTargetFolder, "sales/secret-sub"},
		{kb.ACLTargetFile, "sales/secret-margin.md"},
	} {
		if _, err := vfsPlugin.VFS().UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, kb.UpsertACLPolicyInput{
			TargetKind: target.kind,
			TargetPath: target.path,
			Mode:       kb.ACLModeRestricted,
			Entries: []kb.ACLEntry{
				{SubjectType: kb.ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermAdmin},
			},
		}); err != nil {
			t.Fatalf("restrict %s: %v", target.path, err)
		}
	}

	// Writer patches sales folder metadata.
	resp, raw := tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/folders/meta", map[string]any{
		"path":              "sales",
		"display_title":     "2026 销售中心",
		"summary":           "对外报价与折扣总览",
		"portal_visible":    true,
		"portal_sort_order": 5,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /folders/meta writer expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Reader cannot PATCH /folders/meta -> 403 FORBIDDEN.
	resp, _ = tk.AuthRequest(t, reader, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/folders/meta", map[string]any{
		"path":          "sales",
		"display_title": "Hacked",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("PATCH /folders/meta by reader expected 403, got %d", resp.StatusCode)
	}

	// 1. Writer default view sees v2 WIP README + wip-only.md + guide.md + pricing.xlsx,
	//    but NOT secret-sub or secret-margin.md (ACL enforced!).
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path=sales", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET storefront writer expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sfWriter kb.FolderStorefront
	if err := json.Unmarshal(raw, &sfWriter); err != nil {
		t.Fatalf("decode writer storefront: %v", err)
	}
	if sfWriter.DisplayTitle != "2026 销售中心" || sfWriter.Summary != "对外报价与折扣总览" || sfWriter.View != "draft" || !sfWriter.CanEdit {
		t.Fatalf("unexpected writer storefront meta: %+v", sfWriter)
	}
	if !strings.Contains(sfWriter.ContentMD, "销售导览 v2 WIP") {
		t.Fatalf("writer default view expected v2 WIP content, got %q", sfWriter.ContentMD)
	}
	if len(sfWriter.Subfolders) != 1 || sfWriter.Subfolders[0].RelPath != "sales/public-sub" {
		t.Fatalf("writer subfolders should prune secret-sub, got %+v", sfWriter.Subfolders)
	}
	if len(sfWriter.Handbooks) != 2 { // guide.md + wip-only.md (README.md excluded, secret-margin.md pruned)
		t.Fatalf("writer expected 2 handbooks (guide.md, wip-only.md), got %+v", sfWriter.Handbooks)
	}
	if len(sfWriter.SourceFiles) != 1 || sfWriter.SourceFiles[0].RelPath != "sales/pricing.xlsx" {
		t.Fatalf("writer expected 1 source file (pricing.xlsx), got %+v", sfWriter.SourceFiles)
	}

	// 2. Writer explicitly requesting view=published MUST get v1 published README and NO wip-only.md!
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path=sales&view=published", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET storefront writer view=published expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sfWriterPub kb.FolderStorefront
	if err := json.Unmarshal(raw, &sfWriterPub); err != nil {
		t.Fatalf("decode writer published storefront: %v", err)
	}
	if sfWriterPub.View != "published" || !strings.Contains(sfWriterPub.ContentMD, "销售导览 v1") || strings.Contains(sfWriterPub.ContentMD, "v2 WIP") {
		t.Fatalf("SECURITY: view=published leaked draft content: %q", sfWriterPub.ContentMD)
	}
	if len(sfWriterPub.Handbooks) != 1 || sfWriterPub.Handbooks[0].RelPath != "sales/guide.md" {
		t.Fatalf("SECURITY: view=published must hide unpublished wip-only.md, got %+v", sfWriterPub.Handbooks)
	}

	// 3. Read-only reader attempting ?view=draft MUST STILL be forced into published view (zero WIP draft leak!).
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path=sales&view=draft", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET storefront reader expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sfReader kb.FolderStorefront
	if err := json.Unmarshal(raw, &sfReader); err != nil {
		t.Fatalf("decode reader storefront: %v", err)
	}
	if sfReader.View != "published" || sfReader.CanEdit {
		t.Fatalf("SECURITY: reader must be forced into published view with can_edit=false, got view=%q can_edit=%v", sfReader.View, sfReader.CanEdit)
	}
	if !strings.Contains(sfReader.ContentMD, "销售导览 v1") || strings.Contains(sfReader.ContentMD, "v2 WIP") {
		t.Fatalf("SECURITY: reader leaked v2 WIP content: %q", sfReader.ContentMD)
	}
	if len(sfReader.Handbooks) != 1 || sfReader.Handbooks[0].RelPath != "sales/guide.md" {
		t.Fatalf("SECURITY: reader must only see published guide.md, got %+v", sfReader.Handbooks)
	}

	// 4. Reader requesting restricted subfolder directly -> 403 FORBIDDEN.
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path="+url.QueryEscape("sales/secret-sub"), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("GET storefront on restricted folder expected 403, got %d", resp.StatusCode)
	}

	// 5. Unpublished-only README.md in sales/public-sub MUST NOT leak to reader!
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/public-sub/README.md", []byte("# 仅草稿首页\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write public-sub README.md draft: %v", err)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path="+url.QueryEscape("sales/public-sub"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET public-sub storefront reader expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sfSubReader kb.FolderStorefront
	if err := json.Unmarshal(raw, &sfSubReader); err != nil {
		t.Fatalf("decode public-sub reader storefront: %v", err)
	}
	if sfSubReader.HasStorefront || sfSubReader.ContentMD != "" {
		t.Fatalf("SECURITY: unpublished WIP README.md leaked to read-only user: has=%v content=%q", sfSubReader.HasStorefront, sfSubReader.ContentMD)
	}

	// 6. Explicit storefront_file_path priority over README.md.
	if _, err := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, "sales/custom-home.md", []byte("# 自定义分类首页\n"), "text/markdown", writer.User.ID); err != nil {
		t.Fatalf("write custom-home.md: %v", err)
	}
	if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, writer.User.ID, kb.PublishDocInput{
		Path:          "sales/custom-home.md",
		PublishPolicy: kb.PublishPolicyDirect,
	}); err != nil {
		t.Fatalf("publish custom-home.md: %v", err)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/folders/meta", map[string]any{
		"path":                 "sales",
		"storefront_file_path": "sales/custom-home.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH explicit storefront_file_path expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/folders/storefront?path=sales", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET storefront explicit expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var sfExplicit kb.FolderStorefront
	if err := json.Unmarshal(raw, &sfExplicit); err != nil {
		t.Fatalf("decode explicit storefront: %v", err)
	}
	if !sfExplicit.HasStorefront || sfExplicit.StorefrontFile == nil || sfExplicit.StorefrontFile.RelPath != "sales/custom-home.md" {
		t.Fatalf("expected explicit storefront sales/custom-home.md, got %+v", sfExplicit.StorefrontFile)
	}
	if !strings.Contains(sfExplicit.ContentMD, "自定义分类首页") {
		t.Fatalf("expected custom-home.md content, got %q", sfExplicit.ContentMD)
	}
}

func TestLivingKB_KnowledgeGaps_S3_KAnonymity_And_AdminGate(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	getEvents := subscribeEvents(t, tk.EventBus, extsdk.EventKBGapDetected)

	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "living-gaps-" + uuid.NewString()[:6],
		Name:    "客服知识馆",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}
	personalSp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "personal-gaps-" + uuid.NewString()[:6],
		Name:    "私人空间",
		Kind:    "personal",
	})
	if err != nil {
		t.Fatalf("create personal space: %v", err)
	}

	u1 := tk.CreateUser(t, "u1-"+uuid.NewString()[:6], "u1@example.com", "StrongPass!123", coreauth.RoleMember)
	u2 := tk.CreateUser(t, "u2-"+uuid.NewString()[:6], "u2@example.com", "StrongPass!123", coreauth.RoleMember)
	u3 := tk.CreateUser(t, "u3-"+uuid.NewString()[:6], "u3@example.com", "StrongPass!123", coreauth.RoleMember)
	for _, u := range []string{u1.User.ID, u2.User.ID, u3.User.ID} {
		tk.GrantSpaceAccess(t, sp.Slug, u, coreauth.PermRead)
	}

	// 1. Private/non-public contexts MUST NEVER record into kb_knowledge_gaps.
	resPriv, err := vfsPlugin.VFS().RecordKnowledgeGap(ctx, kb.RecordKnowledgeGapInput{
		OrgID:           tk.Org.ID,
		SpaceID:         sp.ID,
		SpaceSlug:       sp.Slug,
		UserID:          tk.Owner.User.ID,
		Query:           "张三 2026 离职赔偿 38 万协议",
		IsPublicContext: false,
	})
	if err != nil || resPriv.Recorded {
		t.Fatalf("SECURITY S3: non-public context must not record gap, got res=%+v err=%v", resPriv, err)
	}

	// Search in personal space (or with context_scope=private) MUST NOT record a gap.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+personalSp.Slug+"/kb/search", map[string]any{
		"query": "私密个人搜索词",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("personal space search expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var personalGapCnt int
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM kb_knowledge_gaps WHERE space_id = $1::uuid`, personalSp.ID).Scan(&personalGapCnt)
	if personalGapCnt != 0 {
		t.Fatalf("SECURITY S3: personal space search must not record gaps, got %d", personalGapCnt)
	}

	// Search with omitted context_scope (default private/personal) MUST NOT record a gap (Red Team S3 P0-S2).
	resp, raw = tk.AuthRequest(t, u1, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
		"query": "默认不带作用域的私密搜索词",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("default-scope search expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var defaultScopeGapCnt int
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM kb_knowledge_gaps WHERE space_id = $1::uuid`, sp.ID).Scan(&defaultScopeGapCnt)
	if defaultScopeGapCnt != 0 {
		t.Fatalf("SECURITY S3: omitted context_scope search must NOT record gaps, got %d", defaultScopeGapCnt)
	}

	// 2. User 1 searches the same unknown query 3 times via explicit public context -> hit_count=3, unique_askers=1 (STILL SUPPRESSED!).
	sensitiveQuery := "海外仓退货免运费门槛"
	for i := 0; i < 3; i++ {
		resp, raw = tk.AuthRequest(t, u1, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
			"query":         sensitiveQuery,
			"context_scope": "public",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("u1 search #%d expected 200, got %d: %s", i, resp.StatusCode, raw)
		}
	}

	// Non-admin calling GET /kb/gaps -> 403 FORBIDDEN.
	resp, _ = tk.AuthRequest(t, u1, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/gaps", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY S3: non-admin GET /kb/gaps expected 403, got %d", resp.StatusCode)
	}

	// Admin checks GET /kb/gaps after 1 user (3 hits): MUST be suppressed (0 items, suppressed_count=0 to prevent differential oracle)!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/gaps", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin GET /kb/gaps expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), sensitiveQuery) {
		t.Fatalf("SECURITY S3: suppressed 1-asker query leaked in response body: %s", raw)
	}
	var gaps1 kb.ListKnowledgeGapsResult
	if err := json.Unmarshal(raw, &gaps1); err != nil {
		t.Fatalf("decode gaps1: %v", err)
	}
	if gaps1.KThreshold != 3 || len(gaps1.Items) != 0 || gaps1.SuppressedCount != 0 {
		t.Fatalf("expected k=3, items=0, suppressed=0 (anti-oracle) after 1 user, got %+v", gaps1)
	}

	// Verify suppressed gap ID cannot be patched/probed by UUID -> 404 NOT_FOUND.
	var suppressedID string
	if err := tk.Pool.QueryRow(ctx, `SELECT id::text FROM kb_knowledge_gaps WHERE space_id = $1::uuid LIMIT 1`, sp.ID).Scan(&suppressedID); err != nil {
		t.Fatalf("lookup suppressed gap id: %v", err)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/gaps/"+suppressedID, map[string]any{
		"status": "resolved",
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY S3: PATCH on suppressed gap expected 404, got %d", resp.StatusCode)
	}

	// 3. User 2 searches same query (different case/spacing) -> unique_askers=2 (STILL SUPPRESSED!).
	resp, raw = tk.AuthRequest(t, u2, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
		"query":         "  海外仓退货免运费门槛  ",
		"context_scope": "public",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("u2 search expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/gaps", nil)
	var gaps2 kb.ListKnowledgeGapsResult
	_ = json.Unmarshal(raw, &gaps2)
	if len(gaps2.Items) != 0 || gaps2.SuppressedCount != 0 || strings.Contains(string(raw), sensitiveQuery) {
		t.Fatalf("SECURITY S3: 2-asker query must remain suppressed with suppressed_count=0, got %+v", gaps2)
	}
	if len(getEvents()) != 0 {
		t.Fatalf("SECURITY S3: kb.gap.detected must NOT fire before k=3, got %+v", getEvents())
	}

	// 4. User 3 searches same query -> unique_askers=3 -> UNLOCKED + emits kb.gap.detected!
	resp, raw = tk.AuthRequest(t, u3, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
		"query":         sensitiveQuery,
		"context_scope": "public",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("u3 search expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, extsdk.EventKBGapDetected, 1)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/gaps?status=open", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin GET unlocked gaps expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var gaps3 kb.ListKnowledgeGapsResult
	if err := json.Unmarshal(raw, &gaps3); err != nil {
		t.Fatalf("decode gaps3: %v", err)
	}
	if len(gaps3.Items) != 1 || gaps3.SuppressedCount != 0 {
		t.Fatalf("expected 1 unlocked gap and 0 suppressed, got %+v", gaps3)
	}
	if gaps3.Items[0].SampleQuery != sensitiveQuery || gaps3.Items[0].UniqueAskers != 3 || gaps3.Items[0].HitCount != 5 {
		t.Fatalf("unexpected unlocked gap details: %+v", gaps3.Items[0])
	}
	// Ensure raw user IDs are NEVER stored in asker_hashes.
	var askerHashesJSON string
	if err := tk.Pool.QueryRow(ctx, `SELECT asker_hashes::text FROM kb_knowledge_gaps WHERE id = $1::uuid`, gaps3.Items[0].ID).Scan(&askerHashesJSON); err != nil {
		t.Fatalf("read asker_hashes: %v", err)
	}
	for _, uid := range []string{u1.User.ID, u2.User.ID, u3.User.ID} {
		if strings.Contains(askerHashesJSON, uid) {
			t.Fatalf("SECURITY S3: raw user_id %s stored in asker_hashes: %s", uid, askerHashesJSON)
		}
	}

	// 5. Non-admin cannot PATCH unlocked gap -> 403 FORBIDDEN.
	resp, _ = tk.AuthRequest(t, u1, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/gaps/"+gaps3.Items[0].ID, map[string]any{
		"status": "dismissed",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-admin PATCH /kb/gaps/{id} expected 403, got %d", resp.StatusCode)
	}

	// 6. Admin resolves unlocked gap with resolved_target_uri + pinned_answer_md, then dismisses it.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/gaps/"+gaps3.Items[0].ID, map[string]any{
		"status":              "resolved",
		"resolved_target_uri": "fdb://" + sp.Slug + "/kb/doc/policy-1",
		"pinned_answer_md":    "海外仓满 500 美元免退货运费。",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin PATCH resolved expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var updated kb.KnowledgeGap
	if err := json.Unmarshal(raw, &updated); err != nil {
		t.Fatalf("decode updated gap: %v", err)
	}
	if updated.Status != kb.GapStatusResolved || updated.ResolvedBy != tk.Owner.User.ID || updated.ResolvedAt == nil || updated.PinnedAnswerMD != "海外仓满 500 美元免退货运费。" {
		t.Fatalf("unexpected resolved gap: %+v", updated)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/gaps/"+gaps3.Items[0].ID, map[string]any{
		"status": "dismissed",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin PATCH dismissed expected 200, got %d: %s", resp.StatusCode, raw)
	}
	_ = json.Unmarshal(raw, &updated)
	if updated.Status != kb.GapStatusDismissed {
		t.Fatalf("expected status dismissed, got %q", updated.Status)
	}
}

func TestLivingKB_Health_SingleAggregate_And_ACL_Gating(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, func() time.Time { return now })

	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "living-health-" + uuid.NewString()[:6],
		Name:    "制度知识馆",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	member := tk.CreateUser(t, "member-"+uuid.NewString()[:6], "member@example.com", "StrongPass!123", coreauth.RoleMember)
	u2 := tk.CreateUser(t, "u2h-"+uuid.NewString()[:6], "u2h@example.com", "StrongPass!123", coreauth.RoleMember)
	u3 := tk.CreateUser(t, "u3h-"+uuid.NewString()[:6], "u3h@example.com", "StrongPass!123", coreauth.RoleMember)
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, coreauth.PermRead)

	// Create 6 documents covering all lifecycle & review states:
	// 1. ok-pub.md (published, ok)
	// 2. due-pub.md (published, due_soon)
	// 3. overdue-pub.md (published, overdue)
	// 4. secret-overdue.md (published, overdue, RESTRICTED to owner only!)
	// 5. draft-doc.md (draft, ok)
	// 6. deprecated-doc.md (deprecated, ok)
	files := []string{"ok-pub.md", "due-pub.md", "overdue-pub.md", "secret-overdue.md", "draft-doc.md", "deprecated-doc.md"}
	fileIDs := make(map[string]string, len(files))
	for _, f := range files {
		sf, wErr := vfsPlugin.VFS().WriteFile(ctx, sp.Slug, f, []byte("# "+f+"\n"), "text/markdown", tk.Owner.User.ID)
		if wErr != nil {
			t.Fatalf("write %s: %v", f, wErr)
		}
		fileIDs[f] = sf.ID
	}

	for _, f := range []string{"ok-pub.md", "due-pub.md", "overdue-pub.md", "secret-overdue.md", "deprecated-doc.md"} {
		if _, err := vfsPlugin.VFS().PublishDocument(ctx, sp.Slug, tk.Owner.User.ID, kb.PublishDocInput{
			Path:          f,
			PublishPolicy: kb.PublishPolicyDirect,
		}); err != nil {
			t.Fatalf("publish %s: %v", f, err)
		}
	}
	if _, err := vfsPlugin.VFS().DeprecateDocument(ctx, sp.Slug, tk.Owner.User.ID, kb.DeprecateDocInput{
		Path:         "deprecated-doc.md",
		TargetStatus: kb.LifecycleDeprecated,
		Reason:       "superseded",
	}); err != nil {
		t.Fatalf("deprecate deprecated-doc.md: %v", err)
	}

	// Set review states explicitly for deterministic verification.
	dueAt := now.Add(3 * 24 * time.Hour)
	overdueAt := now.Add(-5 * 24 * time.Hour)
	if _, err := tk.Pool.Exec(ctx, `UPDATE kb_doc_governance SET review_state = 'due_soon', next_review_at = $2 WHERE file_id = $1::uuid`, fileIDs["due-pub.md"], dueAt); err != nil {
		t.Fatalf("set due_soon: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE kb_doc_governance SET review_state = 'overdue', next_review_at = $2 WHERE file_id = ANY($1::uuid[])`,
		[]string{fileIDs["overdue-pub.md"], fileIDs["secret-overdue.md"]}, overdueAt); err != nil {
		t.Fatalf("set overdue: %v", err)
	}

	// Restrict secret-overdue.md to owner only.
	if _, err := vfsPlugin.VFS().UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, kb.UpsertACLPolicyInput{
		TargetKind: kb.ACLTargetFile,
		TargetPath: "secret-overdue.md",
		Mode:       kb.ACLModeRestricted,
		Entries: []kb.ACLEntry{
			{SubjectType: kb.ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: kb.ACLEffectAllow, Permission: kb.ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("restrict secret-overdue.md: %v", err)
	}

	// Record 1 unlocked gap (3 askers) and 1 suppressed gap (1 asker).
	for _, uid := range []string{member.User.ID, u2.User.ID, u3.User.ID} {
		if _, err := vfsPlugin.VFS().RecordKnowledgeGap(ctx, kb.RecordKnowledgeGapInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, UserID: uid,
			Query: "高频缺口问题", IsPublicContext: true,
		}); err != nil {
			t.Fatalf("record unlocked gap: %v", err)
		}
	}
	if _, err := vfsPlugin.VFS().RecordKnowledgeGap(ctx, kb.RecordKnowledgeGapInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, UserID: member.User.ID,
		Query: "单人私密低频问题", IsPublicContext: true,
	}); err != nil {
		t.Fatalf("record suppressed gap: %v", err)
	}

	// 1. Admin GET /kb/health sees all counts, open_gaps_count == 1 (only k>=3!), and all 3 attention_docs.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/health", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin GET /kb/health expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var adminHealth kb.SpaceKBHealth
	if err := json.Unmarshal(raw, &adminHealth); err != nil {
		t.Fatalf("decode adminHealth: %v", err)
	}
	if adminHealth.TotalDocs != 6 || adminHealth.PublishedDocs != 4 || adminHealth.DraftDocs != 1 ||
		adminHealth.InReviewDocs != 0 || adminHealth.DeprecatedDocs != 1 ||
		adminHealth.ReviewDueCount != 1 || adminHealth.ReviewOverdueCount != 2 ||
		adminHealth.OpenGapsCount != 1 {
		t.Fatalf("unexpected admin health metrics: %+v", adminHealth)
	}
	// Active non-deprecated = 5; fresh = 5 - 1 - 2 = 2 -> round(2/5*100) = 40.
	if adminHealth.FreshnessRate != 40 {
		t.Fatalf("admin freshness_rate = %d, want 40", adminHealth.FreshnessRate)
	}
	if len(adminHealth.AttentionDocs) != 3 {
		t.Fatalf("admin expected 3 attention docs, got %+v", adminHealth.AttentionDocs)
	}
	// Overdue docs must sort before due_soon docs.
	if adminHealth.AttentionDocs[0].ReviewState != kb.ReviewStateOverdue || adminHealth.AttentionDocs[2].ReviewState != kb.ReviewStateDueSoon {
		t.Fatalf("expected overdue docs sorted before due_soon, got %+v", adminHealth.AttentionDocs)
	}

	// 2. Regular member GET /kb/health MUST receive open_gaps_count == 0 and MUST NOT see secret-overdue.md in attention_docs!
	resp, raw = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/health", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member GET /kb/health expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var memberHealth kb.SpaceKBHealth
	if err := json.Unmarshal(raw, &memberHealth); err != nil {
		t.Fatalf("decode memberHealth: %v", err)
	}
	if memberHealth.OpenGapsCount != 0 {
		t.Fatalf("SECURITY S3: non-admin open_gaps_count must be 0, got %d", memberHealth.OpenGapsCount)
	}
	if len(memberHealth.AttentionDocs) != 2 {
		t.Fatalf("SECURITY: member attention_docs must exclude secret-overdue.md (want 2), got %+v", memberHealth.AttentionDocs)
	}
	for _, doc := range memberHealth.AttentionDocs {
		if doc.RelPath == "secret-overdue.md" {
			t.Fatalf("SECURITY: restricted doc secret-overdue.md leaked in member attention_docs!")
		}
	}
}
