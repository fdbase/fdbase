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
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestFilterRoomTools_AllowlistAndDefaultDenyWorkflowTrigger(t *testing.T) {
	defs := []contracts.ToolDef{
		{Name: "kb_search"},
		{Name: "table_query"},
		{Name: "workflow_trigger"},
	}

	if got := filterRoomTools(nil, nil); got != nil {
		t.Fatalf("empty defs: want nil, got %v", got)
	}

	got := filterRoomTools(defs, nil)
	if len(got) != 2 {
		t.Fatalf("nil policy: want 2 tools (excluding workflow_trigger), got %v", got)
	}
	for _, d := range got {
		if d.Name == "workflow_trigger" {
			t.Fatalf("workflow_trigger must be default-denied when not explicitly allowed")
		}
	}

	got = filterRoomTools(defs, &conversations.AgentPolicy{
		AllowedTools: []string{"kb_search"},
	})
	if len(got) != 1 || got[0].Name != "kb_search" {
		t.Fatalf("allowlist kb_search: got %v", got)
	}

	got = filterRoomTools(defs, &conversations.AgentPolicy{
		AllowedTools: []string{"KB_SEARCH", "workflow_trigger", "table_query"},
		DeniedTools:  []string{"table_query"},
	})
	if len(got) != 2 {
		t.Fatalf("allowlist+denylist: want 2 tools, got %v", got)
	}
	names := map[string]bool{}
	for _, d := range got {
		names[d.Name] = true
	}
	if !names["kb_search"] || !names["workflow_trigger"] || names["table_query"] {
		t.Fatalf("unexpected filtered tools: %v", names)
	}
}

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

	res := resolveProgressiveSkills(skills, "Run /quote-gen for ACME", &conversations.AgentPolicy{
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

func TestExtractMentionSlugs_EdgeCasesAndMapPromotion(t *testing.T) {
	if got := extractMentionSlugs("plain text without at sign"); got != nil {
		t.Fatalf("no @: want nil, got %v", got)
	}
	if got := extractMentionSlugs("isolated @ and @-bad and @_bad"); got != nil {
		t.Fatalf("invalid @ tokens: want nil, got %v", got)
	}

	// Mixed case, dedup, adjacent CJK, consecutive @a@b, >64 char truncation, and >8 unique slugs (map promotion).
	longSlug := strings.Repeat("a", 70)
	text := "Hello @Alpha @alpha @b_1@c-2 @" + longSlug +
		" 中文@d1分析 @d2 @d3 @d4 @d5 @d6 @d7 @d8 @d9 @d2"
	got := extractMentionSlugs(text)
	want := []string{
		"alpha", "b_1", "c-2", strings.Repeat("a", 64),
		"d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractMentionSlugs:\ngot:  %v\nwant: %v", got, want)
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

func TestDepsNilSafetyPolicyMessagesObserverAndLocalReply(t *testing.T) {
	// Nil *Deps safety across all helpers.
	var nilDeps *Deps
	nilDeps.SetKBEmbedder(nil)
	if nilDeps.runtimeToolRegistry() != nil || nilDeps.gatewayClient() != nil || nilDeps.BuildContextEvidenceFetcher() != nil {
		t.Fatalf("expected nil results for nil deps")
	}
	if BuildKBEmbedder(nil) == nil || BuildSmartConversationRunner(nil) == nil || BuildUnifiedConversationRunner(nil) == nil || BuildToolRegistry(nil) == nil {
		t.Fatalf("expected non-nil safe defaults for nil deps")
	}
	if BuildAgentRoomMessagePublisher(nil) != nil {
		t.Fatalf("nil hub must return nil SSE publisher")
	}

	// SSE publisher publishes normalized message and skips blank ConversationID.
	hub := conversations.NewHub(0)
	obs := BuildAgentRoomMessagePublisher(func(convID, evType string, payload any) {
		hub.Publish(convID, evType, payload)
	})
	obs(context.Background(), contracts.AgentRoomMessage{ConversationID: "   "})
	_, ch, unsub := hub.Subscribe("conv-1", 0)
	defer unsub()
	obs(context.Background(), contracts.AgentRoomMessage{
		ID:             1,
		ConversationID: "conv-1",
		ContentMD:      "Hello room",
		SenderType:     "agent",
	})
	select {
	case ev := <-ch:
		if ev.Type != conversations.EventMessageCreated {
			t.Fatalf("unexpected hub event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for SSE observer event")
	}

	// buildAgentPolicyFromRoomProfile parses ToolScope and DefaultPolicy JSON.
	prof := contracts.AgentProfileBridgeSnapshot{
		ID:            "p-1",
		Slug:          "architect",
		Name:          "Architect",
		PersonaMD:     "Design cleanly.",
		ToolScope:     json.RawMessage(`{"allowed_tools":["kb_search"],"denied_tools":["workflow_trigger"],"mcp_servers":["gh"],"skill_slugs":["quote-gen"]}`),
		DefaultPolicy: json.RawMessage(`{"max_tool_turns":4,"context_budget_tokens":8000,"approval_mode":"strict","auto_compact":true}`),
	}
	pol := buildAgentPolicyFromRoomProfile(prof)
	if len(pol.AllowedTools) != 1 || pol.MaxToolTurns != 4 || pol.ApprovalPolicy != "strict" || pol.AutoCompact == nil || !*pol.AutoCompact {
		t.Fatalf("unexpected policy: %+v", pol)
	}

	// buildAgentRoomMessages across all StepRoles + >8 history truncation.
	var hist []contracts.AgentRoomMessage
	for i := 0; i < 10; i++ {
		st := "agent"
		if i%2 == 0 {
			st = "user"
		}
		hist = append(hist, contracts.AgentRoomMessage{SenderType: st, ContentMD: "msg"})
	}
	hist = append(hist, contracts.AgentRoomMessage{SenderType: "agent", ContentMD: "   "})
	for _, role := range []string{"moderator_dispatch", "moderator_synthesis", "pro", "con", "judge", "relay", "other"} {
		msgs := buildAgentRoomMessages(contracts.AgentRoomTurnRequest{
			Agent:        prof,
			Mode:         "debate",
			Round:        1,
			StepRole:     role,
			Prompt:       "Evaluate architecture",
			History:      hist,
			PriorOutputs: []contracts.AgentRoomPriorOutput{{AgentName: "Reviewer", AgentSlug: "rev", StepRole: "con", ContentMD: "Check latency"}},
		})
		if len(msgs) < 3 {
			t.Fatalf("role %s: expected system + history + user msgs, got %d", role, len(msgs))
		}
	}

	// buildGroundedLocalRoomReply for synthesis/judge and standard roles.
	synth := buildGroundedLocalRoomReply(context.Background(), nil, contracts.AgentRoomTurnRequest{
		Agent:        prof,
		StepRole:     "moderator_synthesis",
		Prompt:       "Topic",
		PriorOutputs: []contracts.AgentRoomPriorOutput{{AgentName: "Pro", StepRole: "pro", ContentMD: "Ship it"}},
	}, "degraded note")
	if !strings.Contains(synth.ContentMD, "综合结论") || !strings.Contains(synth.ContentMD, "degraded note") {
		t.Fatalf("unexpected synthesis reply: %+v", synth)
	}
	std := buildGroundedLocalRoomReply(context.Background(), nil, contracts.AgentRoomTurnRequest{
		Agent:    contracts.AgentProfileBridgeSnapshot{Name: "Analyst"},
		StepRole: "pro",
		Round:    2,
		Prompt:   "Analyze Q4",
	}, "fallback")
	if !strings.Contains(std.ContentMD, "本地工作区研判") {
		t.Fatalf("unexpected standard local reply: %+v", std)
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

func TestAIWiring_ContextProviderUnifiedRunnerAndRoomExecutorPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	tk.GatewayStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{AllowPrivateLAN: true})

	for _, mig := range []func(context.Context, *pgxpool.Pool) error{
		kb.Migrate,
		tables.Migrate,
		conversations.Migrate,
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
	convStore := conversations.NewPGStore(tk.Pool)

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
		ConvStore:           convStore,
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
	if len(reg.ListTools(ctx, conversations.RunRequest{OrgID: tk.Org.ID, SpaceID: sp.ID})) == 0 {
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
	pCtx, err := cp.BuildContext(ctx, conversations.RunRequest{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Conversation: conversations.Conversation{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			SpaceSlug:   sp.Slug,
			ProjectID:   "proj-42",
			MemoryMD:    "conv memory",
			SummaryText: "conv summary",
		},
		UserMessage: conversations.Message{ContentMD: "Please review this"},
		AgentPolicy: &conversations.AgentPolicy{PersonaMD: "Be thorough"},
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

	// 2. BuildAgentRoomRunnerBridge (Gateway tool-call loop + mention extraction + moderator assignment).
	bridge := BuildAgentRoomRunnerBridge(deps)
	turnResp, err := bridge.CompleteWithGateway(ctx, contracts.AgentRoomTurnRequest{
		OrgID:    tk.Org.ID,
		SpaceID:  sp.ID,
		StepRole: "moderator_dispatch",
		Mode:     "moderated",
		Round:    1,
		Prompt:   "Please review the rollout plan",
		Agent: contracts.AgentProfileBridgeSnapshot{
			ID:         "agent-1",
			OrgID:      tk.Org.ID,
			Slug:       "lead",
			Name:       "Lead",
			Engine:     "pi",
			ModelAlias: "default",
			PersonaMD:  "Coordinate reviewers.",
		},
	}, "", "")
	if err != nil {
		t.Fatalf("CompleteWithGateway: %v", err)
	}
	if !strings.Contains(turnResp.ContentMD, "Review complete") || len(turnResp.AssignedAgents) != 2 {
		t.Fatalf("unexpected CompleteWithGateway response: %+v", turnResp)
	}

	// 3. BuildUnifiedConversationRunner routes native turns to smart runner and ACP turns to RunnerRegistry.
	unified := BuildUnifiedConversationRunner(deps)
	if _, err := unified.Run(ctx, conversations.RunRequest{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Run:     conversations.AgentRun{Engine: "acp:missing"},
	}, nil); err == nil {
		t.Fatalf("expected error routing unavailable acp:missing engine through RunnerRegistry")
	}

	// 4. BuildContextEvidenceFetcher runs without error.
	fetcher := deps.BuildContextEvidenceFetcher()
	if _, err := fetcher(ctx, tk.Org.ID, sp.ID, "conventions"); err != nil {
		t.Fatalf("BuildContextEvidenceFetcher: %v", err)
	}
}
