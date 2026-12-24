package aiwiring

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestFilterRoomTools_AllowlistAndDefaultDenyWorkflowTrigger(t *testing.T) {
	defs := []conversations.ToolDef{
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

	skills := []devstudio.Skill{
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
	bySlug := map[string]conversations.SkillPrompt{}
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
	dec, err := approver(timeoutCtx, conversations.HITLPermissionRequest{
		SpaceID:  spaceID,
		RunID:    uuid.NewString(),
		ToolName: "shell_exec",
		Summary:  "timeout test",
		Payload:  json.RawMessage(`{"cmd":"ls"}`),
	})
	if !errors.Is(err, conversations.ErrHITLTimeout) || dec.Approved {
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
	dec, err = approver(ctx, conversations.HITLPermissionRequest{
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
	dec, err = approver(ctx, conversations.HITLPermissionRequest{
		SpaceID:  spaceID,
		RunID:    rejectRunID,
		ToolName: "shell_exec",
		Summary:  "reject test",
	})
	if err != nil || dec.Approved {
		t.Fatalf("reject path: want Approved=false, err=nil, got dec=%+v err=%v", dec, err)
	}
}
