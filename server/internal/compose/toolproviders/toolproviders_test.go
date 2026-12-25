package toolproviders

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestSharedHelpers(t *testing.T) {
	ctx := context.Background()
	if got := resolveSlug(ctx, nil, contracts.ToolInvocation{SpaceSlug: "custom"}); got != "custom" {
		t.Fatalf("resolveSlug explicit: got %q", got)
	}
	if got := resolveSlug(ctx, func(context.Context, contracts.ToolInvocation) string { return "from-fn" }, contracts.ToolInvocation{}); got != "from-fn" {
		t.Fatalf("resolveSlug fn: got %q", got)
	}
	if got := resolveSlug(ctx, nil, contracts.ToolInvocation{}); got != "org-all" {
		t.Fatalf("resolveSlug default: got %q", got)
	}
	if got := normalizeCitation(ctx, nil, "fdb://a/b/c/d", nil); got != "fdb://a/b/c/d" {
		t.Fatalf("normalizeCitation nil: got %q", got)
	}
	if got := normalizeCitation(ctx, func(_ context.Context, raw string, _ map[string]any) string { return raw + "#norm" }, "fdb://a/b/c/d", nil); got != "fdb://a/b/c/d#norm" {
		t.Fatalf("normalizeCitation fn: got %q", got)
	}
	if CollapseWhitespace("  a \n\t b   c ") != "a b c" {
		t.Fatal("CollapseWhitespace failed")
	}
	if ClipRunes("hello", 0) != "" || ClipRunes("hello", 10) != "hello" || ClipRunes("abcdef", 3) != "abc…" {
		t.Fatal("ClipRunes failed")
	}
	if FormatRecordSummary(nil, nil, nil) != "{}" {
		t.Fatal("empty FormatRecordSummary should return {}")
	}
	fields := []tables.Field{
		{FieldKey: "b", Name: "Beta", Position: 2},
		{FieldKey: "a", Name: "", Position: 1},
		{FieldKey: "sec", Name: "Secret", Position: 0, Sensitive: true},
	}
	got := FormatRecordSummary(
		map[string]any{"a": "v1", "sec": "HIDDEN", "z_extra": "ze", "empty": "   "},
		map[string]any{"b": 42, "c_comp": "cc"},
		fields,
	)
	if strings.Contains(got, "HIDDEN") || !strings.Contains(got, "a=v1") || !strings.Contains(got, "Beta=42") || !strings.Contains(got, "z_extra=ze") || !strings.Contains(got, "c_comp=cc") {
		t.Fatalf("FormatRecordSummary unexpected: %q", got)
	}
	// Only sensitive field -> "{}"
	if s := FormatRecordSummary(map[string]any{"sec": "HIDDEN"}, nil, fields); s != "{}" {
		t.Fatalf("sensitive-only FormatRecordSummary expected {}, got %q", s)
	}
}

type stubTPChunkIndex struct {
	hits []contracts.ChunkSearchHit
}

func (s *stubTPChunkIndex) ReplaceSourceChunks(context.Context, string, string, string, []contracts.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *stubTPChunkIndex) UpsertChunk(context.Context, contracts.ChunkRecord) (string, error) {
	return "", nil
}
func (s *stubTPChunkIndex) BulkReplaceChunks(context.Context, string, string, []string, []contracts.ChunkRecord) (int, error) {
	return 0, nil
}
func (s *stubTPChunkIndex) DeleteByURIs(context.Context, string, string, []string) (int, error) {
	return 0, nil
}
func (s *stubTPChunkIndex) DeleteByURIPrefix(context.Context, string, string, string, string) error {
	return nil
}
func (s *stubTPChunkIndex) DeleteByProvider(context.Context, string, string) error { return nil }
func (s *stubTPChunkIndex) DeleteByMeta(context.Context, string, string, []string, string, string) error {
	return nil
}
func (s *stubTPChunkIndex) RewriteRelPath(context.Context, string, string, string, string, string) error {
	return nil
}
func (s *stubTPChunkIndex) RewriteRelPathSubtree(context.Context, string, string, string, string) error {
	return nil
}
func (s *stubTPChunkIndex) ListSourceChunks(context.Context, string, string, string) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *stubTPChunkIndex) LookupFirstByURIs(context.Context, string, []string) (contracts.ChunkRecord, bool) {
	return contracts.ChunkRecord{}, false
}
func (s *stubTPChunkIndex) ListByURIs(context.Context, string, []string, int) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *stubTPChunkIndex) ListVFSFileChunks(context.Context, string, string, string, int) ([]contracts.ChunkRecord, error) {
	return nil, nil
}
func (s *stubTPChunkIndex) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	if strings.Contains(strings.ToLower(q.Query), "none") {
		return nil, nil
	}
	return s.hits, nil
}
func (s *stubTPChunkIndex) HasPGVector(context.Context) bool { return false }
func (s *stubTPChunkIndex) SetPGVectorAvailable(bool)        {}
func (s *stubTPChunkIndex) EnsureHNSWIndex(context.Context, string, string, int, contracts.MemoryLeaseFunc) error {
	return nil
}

func initLocalGitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=tester@example.com",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=tester@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Demo Repo\nHello FDBase GitKB\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "pkg"), 0o755); err != nil {
		t.Fatalf("mkdir pkg: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pkg", "hello.go"), []byte("package pkg\nfunc Hello() string { return \"needle-token\" }\n"), 0o644); err != nil {
		t.Fatalf("write hello.go: %v", err)
	}
	run("add", ".")
	run("commit", "-m", "initial commit")
	return dir
}

func TestAllToolProviders_PG17Integration(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Migrate all retained Layer 3 modules exercised by toolproviders.
	for _, fn := range []struct {
		name string
		run  func(context.Context) error
	}{
		{"kb", func(c context.Context) error { return kb.Migrate(c, k.Pool) }},
		{"tables", func(c context.Context) error { return tables.Migrate(c, k.Pool) }},
		{"workflows", func(c context.Context) error { return workflows.Migrate(c, k.Pool) }},
		{"devstudio", func(c context.Context) error { return devstudio.Migrate(c, k.Pool) }},
		{"collab", func(c context.Context) error { return collab.Migrate(c, k.Pool) }},
		{"gitkb", func(c context.Context) error { return gitkb.Migrate(c, k.Pool) }},
	} {
		if err := fn.run(ctx); err != nil {
			t.Fatalf("%s.Migrate: %v", fn.name, err)
		}
	}

	sp := k.CreateSpace(t, "tp-space", "ToolProviders Space")
	spOther := k.CreateSpace(t, "tp-other", "Other Space")
	member := k.CreateUser(t, "tpmem", "tpmem@test.local", "TpMem!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, sp.Slug, member.User.ID, auth.PermRead)

	// Construct live services
	chunkIdx := &stubTPChunkIndex{
		hits: []contracts.ChunkSearchHit{
			{
				ID:             "h1",
				SpaceID:        sp.ID,
				SourceProvider: "vfs",
				SourceKind:     "file",
				SourceURI:      "fdb://tp-space/vfs/file/docs/guide.md",
				HeadingPath:    "Guide",
				Content:        "Guide body snippet",
				Score:          0.95,
			},
			{
				ID:             "h2",
				SpaceID:        sp.ID,
				SourceProvider: "vfs",
				SourceKind:     "file",
				SourceURI:      "fdb://tp-space/vfs/file/notes.md",
				Content:        "Notes fallback title via rel_path",
				AnchorMeta:     map[string]any{"rel_path": "docs/notes.md"},
				Score:          0.80,
			},
			{
				ID:             "h3",
				SpaceID:        sp.ID,
				SourceProvider: "vfs",
				SourceKind:     "file",
				SourceURI:      "fdb://tp-space/vfs/file/raw.md",
				Content:        "Fallback via parsed URI",
				Score:          0.70,
			},
		},
	}
	kbSearch := kb.NewSearchServiceWithIndex(k.Pool, chunkIdx)
	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{DataDir: k.DataDir, Pool: k.Pool, BlobStore: k.BlobStore})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	tblStore := tables.NewStore(k.Pool)
	wfSvc := workflows.NewService(k.Pool, nil, k.EventBus)
	devSvc, err := devstudio.NewService(devstudio.ServiceConfig{Pool: k.Pool, Vault: k.Vault, ArtifactsDir: k.DataDir})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}
	collabSvc := collab.NewService(k.Pool, k.EventBus)
	gitSvc, err := gitkb.NewService(gitkb.ServiceConfig{
		Pool:              k.Pool,
		Vault:             k.Vault,
		DataDir:           k.DataDir,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("gitkb.NewService: %v", err)
	}

	baseInv := contracts.ToolInvocation{
		OrgID:     k.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		UserID:    k.Owner.User.ID,
		UserRole:  auth.RoleOwner,
	}

	// --- 1. ApprovalsProvider ---
	t.Run("ApprovalsProvider", func(t *testing.T) {
		if r := (&ApprovalsProvider{}).ListTools(ctx, contracts.RunRequest{}); len(r) != 0 {
			t.Fatal("nil ApprovalsProvider should list 0 tools")
		}
		if res, _ := (&ApprovalsProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil ApprovalsProvider should fail execute")
		}
		ap := &ApprovalsProvider{Service: k.Approvals}
		if ap.Name() != "approvals" || !ap.Handles("approval_request") || ap.Handles("other") || len(ap.ListTools(ctx, contracts.RunRequest{})) != 1 {
			t.Fatal("ApprovalsProvider metadata mismatch")
		}
		if res, _ := ap.Execute(ctx, contracts.ToolInvocation{OrgID: k.Org.ID, SpaceID: sp.ID, Arguments: json.RawMessage(`{}`)}); !res.IsError {
			t.Fatal("missing summary should fail")
		}
		inv := baseInv
		inv.ToolName = "approval_request"
		inv.Arguments = json.RawMessage(`{"summary":"Deploy v2","payload":{"version":"2.0"}}`)
		res, err := ap.Execute(ctx, inv)
		if err != nil || res.IsError || len(res.Citations) != 1 || !strings.Contains(res.Content, "AI 发起的审批请求") {
			t.Fatalf("approval_request failed: %+v %v", res, err)
		}
	})

	// --- 2. CollabProvider ---
	t.Run("CollabProvider", func(t *testing.T) {
		if (&CollabProvider{}).ListTools(ctx, contracts.RunRequest{}) != nil {
			t.Fatal("nil CollabProvider should list nil")
		}
		if res, _ := (&CollabProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil CollabProvider should fail")
		}
		cp := &CollabProvider{GetService: func() *collab.Service { return collabSvc }}
		if cp.Name() != "collab" || !cp.Handles("collab_list_comments") || !cp.Handles("collab_search_comments") || !cp.Handles("collab_list_backlinks") || cp.Handles("other") || len(cp.ListTools(ctx, contracts.RunRequest{})) != 3 {
			t.Fatal("CollabProvider metadata mismatch")
		}
		// Empty list & search
		inv := baseInv
		inv.ToolName = "collab_list_comments"
		if res, _ := cp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "暂无匹配") {
			t.Fatalf("empty collab_list_comments unexpected: %+v", res)
		}
		inv.ToolName = "collab_search_comments"
		if res, _ := cp.Execute(ctx, inv); !res.IsError {
			t.Fatal("empty query collab_search_comments should fail")
		}
		inv.Arguments = json.RawMessage(`{"query":"nomatch","limit":99}`)
		if res, _ := cp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "未找到") {
			t.Fatalf("nomatch collab_search_comments unexpected: %+v", res)
		}
		// Seed comments + backlinks
		targetURI := "fdb://tp-space/vfs/file/docs/spec.md"
		if _, err := collabSvc.CreateComment(ctx, collab.CreateCommentInput{
			OrgID: k.Org.ID, SpaceID: sp.ID, TargetURI: targetURI, AuthorID: k.Owner.User.ID, Body: "Reviewing deployment checklist",
		}); err != nil {
			t.Fatalf("CreateComment: %v", err)
		}
		if _, err := collabSvc.AddBacklink(ctx, collab.AddBacklinkInput{
			SpaceID: sp.ID, FromURI: "fdb://tp-space/vfs/file/index.md", ToURI: targetURI, Relation: "references",
		}); err != nil {
			t.Fatalf("AddBacklink in: %v", err)
		}
		if _, err := collabSvc.AddBacklink(ctx, collab.AddBacklinkInput{
			SpaceID: sp.ID, FromURI: targetURI, ToURI: "fdb://tp-space/vfs/file/child.md", Relation: "depends_on",
		}); err != nil {
			t.Fatalf("AddBacklink out: %v", err)
		}
		inv.ToolName = "collab_list_comments"
		inv.Arguments = json.RawMessage(`{"target_uri":"` + targetURI + `","limit":99}`)
		if res, _ := cp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "deployment checklist") || len(res.Citations) != 1 {
			t.Fatalf("collab_list_comments unexpected: %+v", res)
		}
		inv.ToolName = "collab_search_comments"
		inv.Arguments = json.RawMessage(`{"query":"checklist"}`)
		if res, _ := cp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "deployment checklist") {
			t.Fatalf("collab_search_comments unexpected: %+v", res)
		}
		inv.ToolName = "collab_list_backlinks"
		inv.Arguments = json.RawMessage(`{}`)
		if res, _ := cp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing target_uri should fail")
		}
		inv.Arguments = json.RawMessage(`{"target_uri":"` + targetURI + `"}`)
		if res, _ := cp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "入链 1 / 出链 1") {
			t.Fatalf("collab_list_backlinks unexpected: %+v", res)
		}
		inv.ToolName = "collab_unknown"
		if res, _ := cp.Execute(ctx, inv); !res.IsError {
			t.Fatal("unknown collab tool should fail")
		}
	})

	// --- 3. KBProvider ---
	t.Run("KBProvider", func(t *testing.T) {
		kp := &KBProvider{
			Search: kbSearch,
			VFS:    vfsSvc,
			NormalizeURI: func(_ context.Context, raw string, _ map[string]any) string {
				return raw
			},
		}
		if kp.Name() != "kb" || !kp.Handles("kb_search") || !kp.Handles("space_read_file") || kp.Handles("x") || len(kp.ListTools(ctx, contracts.RunRequest{})) != 2 {
			t.Fatal("KBProvider metadata mismatch")
		}
		if res, _ := (&KBProvider{}).Execute(ctx, contracts.ToolInvocation{ToolName: "kb_search"}); !res.IsError {
			t.Fatal("nil Search should fail")
		}
		if res, _ := (&KBProvider{}).Execute(ctx, contracts.ToolInvocation{ToolName: "space_read_file"}); !res.IsError {
			t.Fatal("nil VFS should fail")
		}
		if res, _ := kp.Execute(ctx, contracts.ToolInvocation{ToolName: "kb_other"}); !res.IsError {
			t.Fatal("unknown kb tool should fail")
		}

		// Empty VFS dir listing
		inv := baseInv
		inv.ToolName = "space_read_file"
		if res, _ := kp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "暂无文件") {
			t.Fatalf("empty VFS list unexpected: %+v", res)
		}
		// Write file, list dir, read file
		if _, err := vfsSvc.WriteFile(ctx, sp.Slug, "docs/guide.md", []byte("# Guide\nReal VFS content"), "text/markdown", k.Owner.User.ID); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
		if res, _ := kp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "docs") {
			t.Fatalf("populated VFS list unexpected: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"path":"docs/guide.md"}`)
		if res, _ := kp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "Real VFS content") || len(res.Citations) != 1 {
			t.Fatalf("space_read_file unexpected: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"path":"docs/missing.md"}`)
		if res, _ := kp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing VFS file should fail")
		}

		// kb_search: empty query, no hits, 3 hits
		inv.ToolName = "kb_search"
		inv.Arguments = json.RawMessage(`{"query":""}`)
		if res, _ := kp.Execute(ctx, inv); !res.IsError {
			t.Fatal("empty kb_search query should fail")
		}
		inv.Arguments = json.RawMessage(`{"query":"none","top_k":50}`)
		if res, _ := kp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "未在当前空间") {
			t.Fatalf("no-hit kb_search unexpected: %+v", res)
		}
		invEN := inv
		invEN.Locale = "en"
		if res, _ := kp.Execute(ctx, invEN); res.IsError || !strings.Contains(res.Content, `No matching passages were found in this space's knowledge base for "none".`) {
			t.Fatalf("no-hit kb_search (en) unexpected: %+v", res)
		}
		invZH := inv
		invZH.Locale = "zh-CN"
		if res, _ := kp.Execute(ctx, invZH); res.IsError || !strings.Contains(res.Content, "未在当前空间知识库找到") {
			t.Fatalf("no-hit kb_search (zh-CN) unexpected: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"query":"guide"}`)
		if res, _ := kp.Execute(ctx, inv); res.IsError || len(res.Citations) != 3 || !strings.Contains(res.Content, "docs/notes.md") {
			t.Fatalf("kb_search hits unexpected: %+v", res)
		}
	})

	// --- 4. TablesProvider ---
	var tblID, recID string
	t.Run("TablesProvider", func(t *testing.T) {
		if (&TablesProvider{}).ListTools(ctx, contracts.RunRequest{}) != nil {
			t.Fatal("nil TablesProvider should list nil")
		}
		if res, _ := (&TablesProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil TablesProvider should fail")
		}
		tp := &TablesProvider{Store: tblStore}
		if tp.Name() != "tables" || !tp.Handles("table_list") || !tp.Handles("table_query") || !tp.Handles("table_aggregate") || !tp.Handles("table_propose_upsert") || tp.Handles("x") || len(tp.ListTools(ctx, contracts.RunRequest{})) != 4 {
			t.Fatal("TablesProvider metadata mismatch")
		}
		inv := baseInv
		inv.ToolName = "table_list"
		if res, _ := tp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "暂无数据表") {
			t.Fatalf("empty table_list unexpected: %+v", res)
		}

		tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
			OrgID:       k.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "orders",
			Name:        "Orders",
			Description: "Sales orders",
			Fields: []tables.AddFieldInput{
				{FieldKey: "region", Name: "Region", Type: "text"},
				{FieldKey: "amount", Name: "Amount", Type: "number"},
				{FieldKey: "secret_note", Name: "Secret", Type: "text", Sensitive: true},
			},
		})
		if err != nil {
			t.Fatalf("CreateTable: %v", err)
		}
		tblID = tws.Table.ID
		rec, err := tblStore.UpsertRecord(ctx, tblID, tables.Actor{Type: tables.ActorUser, ID: k.Owner.User.ID}, tables.UpsertRecordInput{
			Data: map[string]any{"region": "APAC", "amount": 250.5, "secret_note": "CONFIDENTIAL"},
		})
		if err != nil {
			t.Fatalf("UpsertRecord: %v", err)
		}
		recID = rec.ID
		otherTbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{OrgID: k.Org.ID, SpaceID: spOther.ID, Slug: "other-t", Name: "Other"})
		if err != nil {
			t.Fatalf("CreateTable other: %v", err)
		}

		// table_list
		if res, _ := tp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "Orders") || !strings.Contains(res.Content, "Sales orders") {
			t.Fatalf("table_list unexpected: %+v", res)
		}
		// table_query: missing id, cross-space, by slug (verifies sensitive field omitted!)
		inv.ToolName = "table_query"
		inv.Arguments = json.RawMessage(`{}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing table_id should fail")
		}
		inv.Arguments = json.RawMessage(`{"table_id":"` + otherTbl.Table.ID + `"}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError || !strings.Contains(res.Content, "active space") {
			t.Fatalf("cross-space table_query must fail: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"table_id":"orders","limit":99}`)
		if res, _ := tp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "APAC") || strings.Contains(res.Content, "CONFIDENTIAL") {
			t.Fatalf("table_query unexpected: %+v", res)
		}
		// table_aggregate: missing id, cross-space, grouped + numeric column summary
		inv.ToolName = "table_aggregate"
		inv.Arguments = json.RawMessage(`{}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing table_id aggregate should fail")
		}
		inv.Arguments = json.RawMessage(`{"table_id":"` + otherTbl.Table.ID + `"}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("cross-space aggregate should fail")
		}
		inv.Arguments = json.RawMessage(`{"table_id":"orders","group_by":"region","metric":"sum","metric_field":"amount"}`)
		if res, _ := tp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "APAC") || !strings.Contains(res.Content, "250.50") {
			t.Fatalf("table_aggregate unexpected: %+v", res)
		}
		// table_propose_upsert: invalid json, empty rows, sensitive-only blocked, valid proposal
		inv.ToolName = "table_propose_upsert"
		inv.Arguments = json.RawMessage(`{bad`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("invalid JSON propose should fail")
		}
		inv.Arguments = json.RawMessage(`{"table_id":"orders","rows":[]}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("empty rows propose should fail")
		}
		inv.Arguments = json.RawMessage(`{"table_id":"orders","rows":[{"data":{"secret_note":"only-sensitive"}}]}`)
		if res, _ := tp.Execute(ctx, inv); !res.IsError || !strings.Contains(res.Content, "no writable non-sensitive") {
			t.Fatalf("sensitive-only propose must be blocked: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"table_id":"orders","rows":[{"data":{"region":"EMEA","amount":100,"secret_note":"stripped"}}]}`)
		if res, _ := tp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "proposal_id=") {
			t.Fatalf("table_propose_upsert unexpected: %+v", res)
		}
		inv.ToolName = "table_unknown"
		if res, _ := tp.Execute(ctx, inv); !res.IsError {
			t.Fatal("unknown table tool should fail")
		}
	})

	// --- 5. WorkflowsProvider ---
	var wfID string
	t.Run("WorkflowsProvider", func(t *testing.T) {
		if (&WorkflowsProvider{}).ListTools(ctx, contracts.RunRequest{}) != nil {
			t.Fatal("nil WorkflowsProvider should list nil")
		}
		if res, _ := (&WorkflowsProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil WorkflowsProvider should fail")
		}
		wp := &WorkflowsProvider{GetService: func() *workflows.Service { return wfSvc }}
		if wp.Name() != "workflows" || !wp.Handles("workflow_trigger") || wp.Handles("x") || len(wp.ListTools(ctx, contracts.RunRequest{})) != 1 {
			t.Fatal("WorkflowsProvider metadata mismatch")
		}
		wf, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
			OrgID: k.Org.ID, SpaceID: sp.ID, Name: "Alert Flow", TriggerType: "manual",
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}
		wfID = wf.ID
		inv := baseInv
		inv.ToolName = "workflow_trigger"
		if res, _ := wp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing workflow_id should fail")
		}
		inv.ToolCallID = "call-1"
		inv.Arguments = json.RawMessage(`{"workflow_id":"` + wf.ID + `","payload":{"env":"prod"}}`)
		if res, _ := wp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "run_id=") {
			t.Fatalf("workflow_trigger unexpected: %+v", res)
		}
	})

	// --- 6. GitProvider (real local git init + sync!) ---
	t.Run("GitProvider", func(t *testing.T) {
		if (&GitProvider{}).ListTools(ctx, contracts.RunRequest{}) != nil {
			t.Fatal("nil GitProvider should list nil")
		}
		if res, _ := (&GitProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil GitProvider should fail")
		}
		gp := &GitProvider{GetService: func() *gitkb.Service { return gitSvc }}
		if gp.Name() != "git" || !gp.Handles("git_list_repos") || !gp.Handles("git_tree") || !gp.Handles("git_read_file") || !gp.Handles("git_grep") || !gp.Handles("git_log") || gp.Handles("x") || len(gp.ListTools(ctx, contracts.RunRequest{})) != 5 {
			t.Fatal("GitProvider metadata mismatch")
		}
		inv := baseInv
		inv.ToolName = "git_list_repos"
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "暂无绑定") {
			t.Fatalf("empty git_list_repos unexpected: %+v", res)
		}

		localRepoDir := initLocalGitRepo(t)
		repo, err := gitSvc.BindRepository(ctx, gitkb.BindRepositoryInput{
			SpaceID:     sp.ID,
			Name:        "demo-repo",
			RemoteURL:   localRepoDir,
			TrackedRefs: []string{"main"},
		})
		if err != nil {
			t.Fatalf("BindRepository: %v", err)
		}
		if _, err := gitSvc.SyncRepository(ctx, repo.ID, gitkb.SyncRepositoryInput{}); err != nil {
			t.Fatalf("SyncRepository: %v", err)
		}
		otherRepo, err := gitSvc.BindRepository(ctx, gitkb.BindRepositoryInput{
			SpaceID: spOther.ID, Name: "other-repo", RemoteURL: localRepoDir, TrackedRefs: []string{"main"},
		})
		if err != nil {
			t.Fatalf("BindRepository other: %v", err)
		}

		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "demo-repo") {
			t.Fatalf("git_list_repos unexpected: %+v", res)
		}
		inv.ToolName = "git_tree"
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `"}`)
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "README.md") {
			t.Fatalf("git_tree unexpected: %+v", res)
		}
		// Cross-space repo denial & missing repo_id
		inv.Arguments = json.RawMessage(`{"repo_id":"` + otherRepo.ID + `"}`)
		if res, _ := gp.Execute(ctx, inv); !res.IsError || !strings.Contains(res.Content, "does not belong") {
			t.Fatalf("cross-space git_tree must fail: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{}`)
		if res, _ := gp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing repo_id must fail")
		}

		inv.ToolName = "git_read_file"
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `"}`)
		if res, _ := gp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing path must fail")
		}
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `","path":"pkg/hello.go"}`)
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "needle-token") {
			t.Fatalf("git_read_file unexpected: %+v", res)
		}

		inv.ToolName = "git_grep"
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `"}`)
		if res, _ := gp.Execute(ctx, inv); !res.IsError {
			t.Fatal("missing pattern must fail")
		}
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `","pattern":"no-such-xyz","limit":99}`)
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "未命中") {
			t.Fatalf("git_grep miss unexpected: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `","pattern":"needle-token"}`)
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "pkg/hello.go") || len(res.Citations) == 0 {
			t.Fatalf("git_grep hit unexpected: %+v", res)
		}

		inv.ToolName = "git_log"
		inv.Arguments = json.RawMessage(`{"repo_id":"` + repo.ID + `","limit":99}`)
		if res, _ := gp.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "initial commit") {
			t.Fatalf("git_log unexpected: %+v", res)
		}
		inv.ToolName = "git_unknown"
		if res, _ := gp.Execute(ctx, inv); !res.IsError {
			t.Fatal("unknown git tool should fail")
		}
	})

	// --- 7. ExternalMCPProvider (live httptest mock MCP Streamable HTTP server!) ---
	t.Run("ExternalMCPProvider", func(t *testing.T) {
		if (&ExternalMCPProvider{}).ListTools(ctx, contracts.RunRequest{OrgID: k.Org.ID}) != nil {
			t.Fatal("nil ExternalMCPProvider should list nil")
		}
		if res, _ := (&ExternalMCPProvider{}).Execute(ctx, baseInv); !res.IsError {
			t.Fatal("nil ExternalMCPProvider should fail")
		}
		ep := &ExternalMCPProvider{GetService: func() *devstudio.Service { return devSvc }}
		if ep.Name() != "devstudio_mcp" || !ep.Handles("mcp_discover") || !ep.Handles("mcp__foo__bar") || ep.Handles("other") {
			t.Fatal("ExternalMCPProvider metadata mismatch")
		}

		// Local mock MCP JSON-RPC server supporting initialize, tools/list, tools/call
		mockMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.Header().Set("Content-Type", "application/json")
			switch req.Method {
			case "initialize":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0", "id": req.ID,
					"result": map[string]any{
						"protocolVersion": "2025-03-26",
						"capabilities":    map[string]any{"tools": map[string]any{}},
						"serverInfo":      map[string]any{"name": "mock-mcp", "version": "1.0"},
					},
				})
			case "tools/list":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0", "id": req.ID,
					"result": map[string]any{
						"tools": []map[string]any{{
							"name":        "ping",
							"description": "Ping remote tool",
							"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"msg": map[string]any{"type": "string"}}},
						}},
					},
				})
			case "tools/call":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0", "id": req.ID,
					"result": map[string]any{
						"content": []map[string]any{{"type": "text", "text": "pong-from-mock"}},
					},
				})
			default:
				w.WriteHeader(http.StatusAccepted)
			}
		}))
		defer mockMCP.Close()

		devSvcLocal, err := devstudio.NewService(devstudio.ServiceConfig{
			Pool:                 k.Pool,
			Vault:                k.Vault,
			ArtifactsDir:         k.DataDir,
			AllowPrivateWebhooks: true,
		})
		if err != nil {
			t.Fatalf("devSvcLocal: %v", err)
		}
		epLocal := &ExternalMCPProvider{GetService: func() *devstudio.Service { return devSvcLocal }}

		// Register one eager + one deferred streamable_http MCP server
		if _, err := devSvcLocal.RegisterMCPServer(ctx, devstudio.RegisterMCPServerInput{
			OrgID: k.Org.ID, SpaceID: sp.ID, Slug: "eager-srv", Name: "Eager MCP",
			Transport: devstudio.MCPTransportStreamableHTTP, EndpointURL: mockMCP.URL, Exposure: devstudio.MCPExposureEager,
		}); err != nil {
			t.Fatalf("RegisterMCPServer eager: %v", err)
		}
		if _, err := devSvcLocal.RegisterMCPServer(ctx, devstudio.RegisterMCPServerInput{
			OrgID: k.Org.ID, SpaceID: sp.ID, Slug: "lazy-srv", Name: "Lazy MCP",
			Transport: devstudio.MCPTransportStreamableHTTP, EndpointURL: mockMCP.URL, Exposure: devstudio.MCPExposureDeferred,
		}); err != nil {
			t.Fatalf("RegisterMCPServer deferred: %v", err)
		}

		// ListTools discovers eager tool + emits mcp_discover for deferred server!
		defs := epLocal.ListTools(ctx, contracts.RunRequest{OrgID: k.Org.ID, SpaceID: sp.ID})
		gotNames := map[string]bool{}
		for _, d := range defs {
			gotNames[d.Name] = true
		}
		if !gotNames["mcp__eager-srv__ping"] || !gotNames["mcp_discover"] {
			t.Fatalf("expected eager tool + mcp_discover, got %+v", gotNames)
		}
		// Explicitly binding lazy-srv in AgentPolicy exposes its tools directly
		boundDefs := epLocal.ListTools(ctx, contracts.RunRequest{
			OrgID: k.Org.ID, SpaceID: sp.ID,
			AgentPolicy: &contracts.AgentPolicy{MCPServerSlugs: []string{"lazy-srv"}},
		})
		hasLazyPing := false
		for _, d := range boundDefs {
			if d.Name == "mcp__lazy-srv__ping" {
				hasLazyPing = true
			}
		}
		if !hasLazyPing {
			t.Fatalf("explicitly bound lazy-srv tool should appear in ListTools, got %+v", boundDefs)
		}

		// Execute mcp_discover (all + filtered + no match)
		inv := baseInv
		inv.ToolName = "mcp_discover"
		if res, _ := epLocal.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "mcp__eager-srv__ping") || !strings.Contains(res.Content, "lazy-srv") {
			t.Fatalf("mcp_discover all unexpected: %+v", res)
		}
		inv.Arguments = json.RawMessage(`{"server_slug":"no-such"}`)
		if res, _ := epLocal.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "未发现") {
			t.Fatalf("mcp_discover miss unexpected: %+v", res)
		}

		// Execute external MCP tool: invalid name, missing server, valid call
		inv.ToolName = "mcp__bad"
		if res, _ := epLocal.Execute(ctx, inv); !res.IsError {
			t.Fatal("invalid MCP tool name should fail")
		}
		inv.ToolName = "mcp__unknown__ping"
		if res, _ := epLocal.Execute(ctx, inv); !res.IsError {
			t.Fatal("unknown MCP server should fail")
		}
		inv.ToolName = "mcp__eager-srv__ping"
		inv.Arguments = json.RawMessage(`{"msg":"hi"}`)
		if res, _ := epLocal.Execute(ctx, inv); res.IsError || !strings.Contains(res.Content, "pong-from-mock") {
			t.Fatalf("mcp__eager-srv__ping unexpected: %+v", res)
		}
	})

	// --- 8. ResourceResolveProvider (retained core domain kinds + fallback!) ---
	t.Run("ResourceResolveProvider", func(t *testing.T) {
		rp := &ResourceResolveProvider{
			KBVFS:       vfsSvc,
			Tables:      tblStore,
			Approvals:   k.Approvals,
			ExtRegistry: k.ExtRegistry,
			GetWorkflow: func() *workflows.Service { return wfSvc },
		}
		if rp.Name() != "resource_resolve" || !rp.Handles("resource_resolve") || rp.Handles("x") || len(rp.ListTools(ctx, contracts.RunRequest{})) != 1 {
			t.Fatal("ResourceResolveProvider metadata mismatch")
		}

		runResolve := func(inv contracts.ToolInvocation, uri string) contracts.ToolResult {
			inv.ToolName = "resource_resolve"
			inv.Arguments = json.RawMessage(`{"uri":"` + uri + `"}`)
			res, err := rp.Execute(ctx, inv)
			if err != nil {
				t.Fatalf("Execute(%s): %v", uri, err)
			}
			return res
		}

		if r := runResolve(baseInv, "http://invalid"); !r.IsError {
			t.Fatal("non-fdb URI should fail")
		}
		if r := runResolve(baseInv, "fdb://onlytwo/seg"); !r.IsError {
			t.Fatal("2-segment fdb URI should fail")
		}

		// File, table (by ID & slug), record, workflow, approval, 3-segment fallback
		apv, _ := k.Approvals.Create(ctx, approvals.CreateInput{
			OrgID: k.Org.ID, SpaceID: sp.ID, Kind: "general", ContextSummary: json.RawMessage(`{"title":"Check"}`), Payload: json.RawMessage(`{}`),
		})
		cases := []struct {
			uri     string
			wantSub string
		}{
			{"fdb://tp-space/vfs/file/docs/guide.md", "Real VFS content"},
			{"fdb://tp-space/tables/table/" + tblID, "Orders"},
			{"fdb://tp-space/tables/table/orders", "Orders"},
			{"fdb://tp-space/tables/record/orders/" + recID, "APAC"},
			{"fdb://tp-space/workflows/workflow/" + wfID, "Alert Flow"},
			{"fdb://tp-space/approvals/approval/" + apv.ID, apv.ID},
			{"fdb://tp-space/unknown/fallback-id", "资源 `fdb://tp-space/unknown/fallback-id`"},
		}
		for _, tc := range cases {
			r := runResolve(baseInv, tc.uri)
			if r.IsError || !strings.Contains(r.Content, tc.wantSub) {
				t.Fatalf("resolve(%s) got isErr=%v content=%q want %q", tc.uri, r.IsError, r.Content, tc.wantSub)
			}
		}
		_ = member
	})
}
