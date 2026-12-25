package aiwiring

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/manifest"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestResolveProgressiveSkills_SlashKeywordAndBound(t *testing.T) {
	if got := resolveProgressiveSkills(nil, "hello", nil); got != nil {
		t.Fatalf("empty skills: want nil, got %v", got)
	}

	skills := []contracts.SkillEntry{
		{Slug: "empty-content"},
		{
			Slug:      "quote-gen",
			Name:      "Quote Generator",
			ContentMD: "---\nname: Quote Generator\ndescription: Build sales quotes\ntriggers:\n  - quotation\n  - 报价\nallowed_tools:\n  - table_query\n---\nAlways verify unit prices.",
		},
		{
			Slug:      "sql-audit",
			Name:      "SQL Auditor",
			ContentMD: "---\ndescription: Audit SQL queries\ntriggers:\n  - explain analyze\n---\nCheck indexes first.",
		},
		{
			Slug:      "bound-skill",
			Name:      "Bound Skill",
			ContentMD: "Bound instructions body.",
		},
	}

	if matchesSkillSlashCommand("/quote-gen-extra please", "quote-gen") {
		t.Fatalf("slash command should not match partial slug prefix")
	}
	if !matchesSkillSlashCommand("please run /quote-gen now", "quote-gen") {
		t.Fatalf("expected /quote-gen to match")
	}

	res := resolveProgressiveSkills(skills, "Run /quote-gen for ACME", &contracts.AgentPolicy{
		SkillSlugs: []string{"bound-skill"},
	})
	if len(res) != 3 {
		t.Fatalf("expected 3 non-empty skills, got %d", len(res))
	}
	bySlug := map[string]contracts.SkillPrompt{}
	for _, s := range res {
		bySlug[s.Slug] = s
	}
	if !bySlug["quote-gen"].Activated || !strings.Contains(bySlug["quote-gen"].PromptMD, "Always verify unit prices.") {
		t.Fatalf("expected quote-gen activated via slash command: %+v", bySlug["quote-gen"])
	}
	if bySlug["sql-audit"].Activated || bySlug["sql-audit"].PromptMD != "" {
		t.Fatalf("expected sql-audit inactive with empty PromptMD: %+v", bySlug["sql-audit"])
	}
	if !bySlug["bound-skill"].Activated || bySlug["bound-skill"].PromptMD != "Bound instructions body." {
		t.Fatalf("expected bound-skill activated via policy: %+v", bySlug["bound-skill"])
	}

	resKW := resolveProgressiveSkills(skills, "Please run EXPLAIN ANALYZE on slow query", nil)
	for _, s := range resKW {
		if s.Slug == "sql-audit" && !s.Activated {
			t.Fatalf("expected sql-audit activated via keyword trigger")
		}
		if s.Slug == "quote-gen" && s.Activated {
			t.Fatalf("quote-gen should remain inactive")
		}
	}
}

func TestBuildTierAHITLApprover_NilApproveRejectAndTimeout(t *testing.T) {
	if fn := BuildTierAHITLApprover(nil, nil); fn != nil {
		t.Fatalf("expected nil approver when approvalSvc is nil")
	}

	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 HITL approver test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	var spaceID, userID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all' LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup space: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users ORDER BY created_at ASC LIMIT 1`).Scan(&userID); err != nil {
		t.Fatalf("lookup user: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	approvalSvc := approvals.NewService(pool, bus)
	approver := BuildTierAHITLApprover(approvalSvc, bus)

	timeoutCtx, tCancel := context.WithTimeout(ctx, 80*time.Millisecond)
	defer tCancel()
	dec, err := approver(timeoutCtx, contracts.HITLPermissionRequest{
		SpaceID:  spaceID,
		RunID:    uuid.NewString(),
		ToolName: "shell_exec",
		Summary:  "timeout test",
		Payload:  json.RawMessage(`{"cmd":"ls"}`),
	})
	if !errors.Is(err, contracts.ErrHITLTimeout) || dec.Approved {
		t.Fatalf("timeout path: want ErrHITLTimeout & Approved=false, got dec=%+v err=%v", dec, err)
	}

	approveRunID := uuid.NewString()
	go func() {
		time.Sleep(40 * time.Millisecond)
		var appID string
		_ = pool.QueryRow(context.Background(), `SELECT id::text FROM approval_requests WHERE run_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, approveRunID).Scan(&appID)
		if appID != "" {
			_, _ = approvalSvc.Decide(context.Background(), appID, userID, approvals.StatusApproved, "looks good")
		}
	}()
	dec, err = approver(ctx, contracts.HITLPermissionRequest{
		SpaceID:  spaceID,
		RunID:    approveRunID,
		ToolName: "shell_exec",
		Summary:  "approve test",
	})
	if err != nil || !dec.Approved {
		t.Fatalf("approve path: want Approved=true, err=nil, got dec=%+v err=%v", dec, err)
	}

	rejectRunID := uuid.NewString()
	go func() {
		time.Sleep(40 * time.Millisecond)
		var appID string
		_ = pool.QueryRow(context.Background(), `SELECT id::text FROM approval_requests WHERE run_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, rejectRunID).Scan(&appID)
		if appID != "" {
			_, _ = approvalSvc.Decide(context.Background(), appID, userID, approvals.StatusRejected, "unsafe command")
		}
	}()
	dec, err = approver(ctx, contracts.HITLPermissionRequest{
		SpaceID:  spaceID,
		RunID:    rejectRunID,
		ToolName: "shell_exec",
		Summary:  "reject test",
	})
	if err != nil || dec.Approved {
		t.Fatalf("reject path: want Approved=false, err=nil, got dec=%+v err=%v", dec, err)
	}
}

func TestRenderContextPackMarkdown_ParityAndEdgeCases(t *testing.T) {
	if got := RenderContextPackMarkdown(nil); got != "" {
		t.Fatalf("nil pack: want empty, got %q", got)
	}
	if got := RenderContextPackMarkdown(&contracts.ContextPackDocument{}); got != "" {
		t.Fatalf("empty pack: want empty, got %q", got)
	}

	// Parity check for writeCollapsedClippedRunes vs clipRunes(collapseWhitespace(...)) on tricky inputs.
	samples := []string{
		"",
		"   \t\n  ",
		"a   ",
		"a   b   ",
		"a  b  c",
		"你好  世界\t测试\n文本  ",
		"  leading   spaces and\u3000ideographic\u00a0spaces  trailing  ",
		"invalid\xffutf8\xfebytes  here",
		strings.Repeat("中A ", 200),
	}
	for _, s := range samples {
		for _, limit := range []int{0, 1, 2, 3, 5, 10, 360} {
			want := clipRunes(collapseWhitespace(s), limit)
			var sb strings.Builder
			writeCollapsedClippedRunes(&sb, s, limit)
			got := sb.String()
			if got != want {
				t.Fatalf("writeCollapsedClippedRunes(%q, %d) = %q, want %q", s, limit, got, want)
			}
		}
	}

	pack := &contracts.ContextPackDocument{
		L1Invariants: []string{"Invariant 1", "Invariant 2"},
		Sections: []contracts.ContextPackSection{
			{Key: "empty_sec"},
			{
				Key: "fallback_key",
				Items: []contracts.ContextEvidenceItem{
					{
						Title:     "Item A",
						Content:   "  Multi\n\tspace   内容  ",
						Citation:  "fdb://org-all/vfs/file/a.md",
						Freshness: "stale",
					},
				},
			},
		},
	}
	md := RenderContextPackMarkdown(pack)
	for _, substr := range []string{"### 核心不变式 (L1 Invariants)", "- Invariant 1", "### fallback_key", "- **Item A**: Multi space 内容 (`fdb://org-all/vfs/file/a.md`) [stale]"} {
		if !strings.Contains(md, substr) {
			t.Fatalf("RenderContextPackMarkdown missing %q in:\n%s", substr, md)
		}
	}
}

func TestResolveProgressiveSkills_ManifestFrontmatterAndSlashEdgeCases(t *testing.T) {
	cases := []string{
		"plain body without frontmatter",
		"---\nname: Simple Skill\ndescription: Does things\ntriggers:\n  - alpha\n  - ALPHA\n  - 报价\nallowed_tools:\n  - kb_search\n  - table_query\n---\nBody text here.",
		"---\ntitle: Alias Title\nname: Canonical Name\nsummary: Alias Summary\ndescription: Canonical Desc\ntriggers: one, two, ONE\nallowed-tools: kb_search, git_search\n---\nHello!",
		"---\ntitle: Only Title\nsummary: Only Summary\nversion: v1.0\n---\nBody.",
		"\ufeff---\nname: BOM Skill\n---\nBody after BOM.",
		"---\r\nname: CRLF Skill\r\n---\r\nBody CRLF.",
		"---\nname: \"Quoted: Name\"\ntriggers: [a, b]\n---\nQuoted body.",
		"---\nname: Commented # inline comment\n---\nComment body.",
		"---\nname: Unknown Key\ncustom_field: 123\n---\nCustom body.",
		"---\nname: null\ndescription: ~\n---\nNull body.",
		"---\nname: Unclosed frontmatter\nstill body",
		"---\nname: Dots Close\n...\nAfter dots.",
		"---",
		"---\n  bad_indent: x\n---\nBody",
	}
	for i, tc := range cases {
		wantFM, wantBody := manifest.ParseSkillFrontmatter(tc)
		gotList := resolveProgressiveSkills([]contracts.SkillEntry{{
			Slug:      "case-skill",
			ContentMD: tc,
		}}, "/case-skill", nil)
		if len(gotList) != 1 {
			t.Fatalf("case %d: expected 1 resolved skill, got %d", i, len(gotList))
		}
		got := gotList[0]
		expectedBody := wantBody
		if expectedBody == "" {
			expectedBody = tc
		}
		if got.PromptMD != expectedBody {
			t.Fatalf("case %d body mismatch:\ngot:  %q\nwant: %q", i, got.PromptMD, expectedBody)
		}
		if !reflect.DeepEqual(got.Triggers, wantFM.Triggers) || !reflect.DeepEqual(got.AllowedTools, wantFM.AllowedTools) {
			t.Fatalf("case %d triggers/tools mismatch:\ngot:  %+v\nwant: %+v", i, got, wantFM)
		}
	}

	// Extra slash-command edge cases: /skill:<slug>, >8 slash tokens, non-word slug fallback, empty body fallback.
	skills := []contracts.SkillEntry{
		{Slug: "s1", ContentMD: "---\nname: S1\n---\nBody 1"},
		{Slug: "s.dot", ContentMD: "---\nname: SDot\n---"},
	}
	prompt := "/a /b /c /d /e /f /g /h /i /skill:s1 /s.dot"
	res := resolveProgressiveSkills(skills, prompt, nil)
	if len(res) != 2 || !res[0].Activated || !res[1].Activated || res[1].PromptMD == "" {
		t.Fatalf("unexpected resolveProgressiveSkills edge result: %+v", res)
	}
}

func TestDepsNilSafetyAndCitationNormalization(t *testing.T) {
	// Nil *Deps safety across all helpers.
	var nilDeps *Deps
	nilDeps.SetKBEmbedder(nil)
	if nilDeps.runtimeToolRegistry() != nil || nilDeps.gatewayClient() != nil || nilDeps.BuildContextEvidenceFetcher() != nil {
		t.Fatalf("expected nil results for nil deps")
	}
	if BuildKBEmbedder(nil) == nil || BuildSmartConversationRunner(nil) == nil || BuildUnifiedConversationRunner(nil) == nil || BuildToolRegistry(nil) == nil {
		t.Fatalf("expected non-nil safe defaults for nil deps")
	}

	// normalizeVFSFileCitationURI with anchorMeta rel_path and non-vfs URIs.
	if got := normalizeVFSFileCitationURI(context.Background(), nil, "not-a-uri", nil); got != "not-a-uri" {
		t.Fatalf("non-uri: got %q", got)
	}
	fileUUID := uuid.NewString()
	rawURI := "fdb://org-all/vfs/file/" + fileUUID
	gotNorm := normalizeVFSFileCitationURI(context.Background(), nil, rawURI, map[string]any{"rel_path": "/docs/spec.md"})
	if gotNorm != "fdb://org-all/vfs/file/docs/spec.md" {
		t.Fatalf("normalizeVFSFileCitationURI: got %q", gotNorm)
	}
}

type stubSkillCatalog struct {
	skills []contracts.SkillEntry
}

func (s stubSkillCatalog) ListEnabledSkills(_ context.Context, _, _ string, _ int) ([]contracts.SkillEntry, error) {
	return s.skills, nil
}

type stubResolver struct {
	title   string
	summary string
}

func (r stubResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "projects" && uri.Kind == "project"
}

func (r stubResolver) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     r.title,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: uri.Space,
		Summary:   r.summary,
	}, nil
}

func TestAIWiring_ContextProviderAndUnifiedRunnerPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	tk.GatewayStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{AllowPrivateLAN: true})

	for _, mig := range []func(context.Context, *pgxpool.Pool) error{
		kb.Migrate,
		tables.Migrate,
	} {
		if err := mig(ctx, tk.Pool); err != nil {
			t.Fatalf("migrate: %v", err)
		}
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := kb.EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}

	vfs, err := kb.NewVFSService(kb.VFSConfig{DataDir: tk.DataDir, Pool: tk.Pool, EventBus: tk.EventBus, BlobStore: tk.BlobStore})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	_, _ = vfs.WriteFile(ctx, sp.Slug, "MEMORY.md", []byte("Remember space conventions."), "text/markdown", tk.Owner.User.ID)

	kbSearch := kb.NewSearchService(tk.Pool)
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	_, _ = tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, Slug: "crm", Name: "CRM",
	})

	// Dynamically provide ContextPackContributor, SkillCatalogReader, and ResourceResolver on Cordis Container!
	extruntime.Provide(tk.Container.RootScope(), extruntime.CapContextPackContributor, contracts.ContextPackContributor(contracts.ContextPackContributorFunc(
		func(_ context.Context, req contracts.ContextPackRequest) (string, error) {
			if req.ProjectID == "" {
				return "", nil
			}
			return "### Dynamic Project Context\n- project=" + req.ProjectID, nil
		},
	)))
	extruntime.Provide(tk.Container.RootScope(), extruntime.CapSkillCatalogReader, contracts.SkillCatalogReader(stubSkillCatalog{
		skills: []contracts.SkillEntry{
			{
				Slug:      "review-kit",
				Name:      "Review Kit",
				ContentMD: "---\nname: Review Kit\ntriggers:\n  - review\n---\nAlways check edge cases.",
			},
		},
	}))
	tk.Container.RootScope().RegisterResolver([]string{"projects"}, stubResolver{
		title:   "Apollo Launch",
		summary: "Q4 release milestone",
	})

	// Mock OpenAI-compatible gateway server returning 1 tool_call turn then a final answer.
	var turnCount int
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		turnCount++
		w.Header().Set("Content-Type", "application/json")
		if turnCount == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{
						"message": map[string]any{
							"role":    "assistant",
							"content": "",
							"tool_calls": []map[string]any{
								{
									"id":   "call_1",
									"type": "function",
									"function": map[string]any{
										"name":      "kb_search",
										"arguments": `{"query":"conventions"}`,
									},
								},
								{
									"id":   "call_2",
									"type": "function",
									"function": map[string]any{
										"name":      "workflow_trigger",
										"arguments": `{}`,
									},
								},
							},
						},
					},
				},
				"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 10},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"role":    "assistant",
						"content": "Review complete. Handing off to @qa_lead and @architect.",
					},
				},
			},
			"usage": map[string]any{"prompt_tokens": 30, "completion_tokens": 15},
		})
	}))
	defer mockLLM.Close()

	isLocal := true
	enabled := true
	prov, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID: tk.Org.ID, Slug: "mock-openai", Name: "Mock OpenAI", Protocol: "openai",
		BaseURL: mockLLM.URL + "/v1", APIKey: "sk-test", IsLocal: &isLocal, Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	if _, err := tk.GatewayStore.UpsertAlias(ctx, gateway.UpsertAliasInput{
		OrgID: tk.Org.ID, Alias: "default", ProviderID: prov.ID, UpstreamModel: "mock-gpt",
	}); err != nil {
		t.Fatalf("UpsertAlias: %v", err)
	}

	runnerReg := agent.NewRunnerRegistry()
	deps := &Deps{
		ResolveDefaultOrgID: func(context.Context) string { return tk.Org.ID },
		ResolveSpaceSlug:    func(context.Context, string) string { return sp.Slug },
		DataDir:             tk.DataDir,
		GatewayStore:        tk.GatewayStore,
		GatewayClient:       gateway.NewClient(tk.GatewayStore, gateway.WithClientAllowPrivateLAN(true)),
		RunnerRegistry:      runnerReg,
		KBVFS:               vfs,
		KBSearch:            kbSearch,
		TablesStore:         tblStore,
		ApprovalsSvc:        tk.Approvals,
		ExtRegistry:         tk.ExtRegistry,
		Container:           tk.Container,
		EventBus:            tk.EventBus,
	}
	_ = BuildKBEmbedder(deps)

	// 1. BuildToolRegistry (including Cordis dynamic resource_resolve) & fdbaseContextProvider.BuildContext.
	reg := BuildToolRegistry(deps)
	if len(reg.ListTools(ctx, contracts.RunRequest{OrgID: tk.Org.ID, SpaceID: sp.ID})) == 0 {
		t.Fatalf("expected core tools registered")
	}
	resTool, err := reg.ExecuteTool(ctx, contracts.ToolInvocation{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		ToolName:  "resource_resolve",
		Arguments: json.RawMessage(`{"uri":"fdb://org-all/projects/project/proj-42"}`),
	})
	if err != nil || resTool.IsError || !strings.Contains(resTool.Content, "Apollo Launch") {
		t.Fatalf("expected Cordis dynamic resource_resolve for project URI, got res=%+v err=%v", resTool, err)
	}

	cp := &fdbaseContextProvider{deps: deps}
	pCtx, err := cp.BuildContext(ctx, contracts.RunRequest{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Conversation: contracts.Conversation{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			SpaceSlug:   sp.Slug,
			ProjectID:   "proj-42",
			MemoryMD:    "conv memory",
			SummaryText: "conv summary",
		},
		UserMessage: contracts.Message{ContentMD: "Please review this"},
		AgentPolicy: &contracts.AgentPolicy{PersonaMD: "Be thorough"},
	})
	if err != nil {
		t.Fatalf("BuildContext: %v", err)
	}
	if !strings.Contains(pCtx.SpaceMemoryMD, "Remember space conventions.") ||
		!strings.Contains(pCtx.WorkspaceSummary, "CRM") ||
		!strings.Contains(pCtx.ProjectContextMD, "project=proj-42") ||
		len(pCtx.Skills) != 1 || !pCtx.Skills[0].Activated {
		t.Fatalf("unexpected PromptContext: %+v", pCtx)
	}

	// 2. BuildUnifiedConversationRunner routes native turns to smart runner (with mock LLM tool loop)
	//    and ACP turns to RunnerRegistry.
	unified := BuildUnifiedConversationRunner(deps)
	nativeRes, err := unified.Run(ctx, contracts.RunRequest{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ModelAlias:  "default",
		UserMessage: contracts.Message{ContentMD: "Please review the rollout plan"},
		Conversation: contracts.Conversation{
			OrgID:     tk.Org.ID,
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
		},
	}, nil)
	if err != nil || !strings.Contains(nativeRes.ContentMD, "Review complete") {
		t.Fatalf("expected smart runner tool loop completion, got res=%+v err=%v", nativeRes, err)
	}
	if _, err := unified.Run(ctx, contracts.RunRequest{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Run:     contracts.AgentRun{Engine: "acp:missing"},
	}, nil); err == nil {
		t.Fatalf("expected error routing unavailable acp:missing engine through RunnerRegistry")
	}

	// 3. BuildContextEvidenceFetcher runs without error.
	fetcher := deps.BuildContextEvidenceFetcher()
	if _, err := fetcher(ctx, tk.Org.ID, sp.ID, "conventions"); err != nil {
		t.Fatalf("BuildContextEvidenceFetcher: %v", err)
	}
}
