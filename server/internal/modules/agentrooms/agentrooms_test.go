package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool           *pgxpool.Pool
	orgID          string
	spaceID        string
	spaceSlug      string
	localSpaceID   string
	localSpaceSlug string
	userID         string
}

func openTestPG(t *testing.T) testPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := conversations.Migrate(ctx, pool); err != nil {
		t.Fatalf("conversations.Migrate failed: %v", err)
	}
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("agentrooms.Migrate failed: %v", err)
	}
	// Verify second Migrate call is strictly idempotent.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("agentrooms.Migrate second pass failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "ar-org-" + suffix
	spaceSlug := "ar-space-" + suffix
	localSpaceSlug := "ar-local-" + suffix
	username := "ar_user_" + suffix

	var orgID, userID, spaceID, localSpaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "AgentRooms Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'AgentRooms Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'AgentRooms Any Space', $4, 'any')
		RETURNING id::text
	`, orgID, userID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'AgentRooms LocalOnly Space', $4, 'local_only')
		RETURNING id::text
	`, orgID, userID, localSpaceSlug, "/tmp/fdbase-test/"+localSpaceSlug).Scan(&localSpaceID); err != nil {
		t.Fatalf("seed local_only space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return testPGFixture{
		pool:           pool,
		orgID:          orgID,
		spaceID:        spaceID,
		spaceSlug:      spaceSlug,
		localSpaceID:   localSpaceID,
		localSpaceSlug: localSpaceSlug,
		userID:         userID,
	}
}

func seedConversation(t *testing.T, fx testPGFixture, spaceID, mode string) string {
	t.Helper()
	ctx := context.Background()
	slug := "room-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	var convID string
	err := fx.pool.QueryRow(ctx, `
		INSERT INTO conversations (org_id, space_id, origin, source_driver, slug, title, kind, mode, visibility, status, owner_id)
		VALUES ($1::uuid, $2::uuid, 'native', 'fdbase', $3, 'Multi-Agent War Room', 'war_room', $4, 'space', 'active', $5::uuid)
		RETURNING id::text
	`, fx.orgID, spaceID, slug, mode, fx.userID).Scan(&convID)
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	return convID
}

func TestModuleManifestAndRegistry(t *testing.T) {
	mod := NewModule(nil)
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.ID != "fdbase.agent-rooms" {
		t.Fatalf("expected ID fdbase.agent-rooms, got %q", manifest.ID)
	}
	if manifest.Slug != "agent-rooms" {
		t.Fatalf("expected Slug agent-rooms, got %q", manifest.Slug)
	}
	if manifest.Runtime.Tier != extsdk.TierInProcess {
		t.Fatalf("expected Tier in_process, got %q", manifest.Runtime.Tier)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register failed: %v", err)
	}
	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	h, err := reg.CheckHealth(ctx, ModuleSlug)
	if err != nil || !h.Healthy || h.State != "ready" {
		t.Fatalf("expected healthy/ready status, got %+v (err=%v)", h, err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
}

func TestAgentProfilesCRUDAndLocalOnlyBlocking_PG17(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool)

	// Verify module_schema_migrations recorded agent-rooms namespace.
	var recorded bool
	if err := fx.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = 'agent-rooms' AND version = '0001_mod_agent_rooms.sql'
		)
	`).Scan(&recorded); err != nil || !recorded {
		t.Fatalf("expected migration recorded in module_schema_migrations, err=%v recorded=%v", err, recorded)
	}

	// Empty list must return non-nil [] (JSON "[]").
	emptyList, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: fx.orgID})
	if err != nil {
		t.Fatalf("ListProfiles empty failed: %v", err)
	}
	if emptyList == nil || len(emptyList) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", emptyList)
	}
	if raw, _ := json.Marshal(emptyList); string(raw) != "[]" {
		t.Fatalf("expected JSON [], got %s", string(raw))
	}

	// Direct ValidateProfileForSpace check.
	extKinds := []string{AgentKindExternalACP, AgentKindExternalMCP, AgentKindWebhookBot, AgentKindService}
	for _, k := range extKinds {
		err := ValidateProfileForSpace(AgentProfile{Slug: "ext-" + k, Kind: k}, SpaceModelPolicyLocalOnly)
		if !errors.Is(err, ErrExternalAgentBlocked) {
			t.Fatalf("expected ErrExternalAgentBlocked for kind=%s in local_only, got %v", k, err)
		}
		if err := ValidateProfileForSpace(AgentProfile{Slug: "ext-" + k, Kind: k}, SpaceModelPolicyAny); err != nil {
			t.Fatalf("expected kind=%s allowed in any space, got %v", k, err)
		}
	}
	if err := ValidateProfileForSpace(AgentProfile{Slug: "local-pi", Kind: AgentKindInternal}, SpaceModelPolicyLocalOnly); err != nil {
		t.Fatalf("expected internal agent allowed in local_only space, got %v", err)
	}

	// DB-enforced local_only block on CreateProfile.
	_, err = svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:   fx.orgID,
		SpaceID: fx.localSpaceID,
		Slug:    "ext-codex-blocked",
		Name:    "External Codex",
		Kind:    AgentKindExternalACP,
		Engine:  EngineACPCodex,
	})
	if !errors.Is(err, ErrExternalAgentBlocked) {
		t.Fatalf("expected ErrExternalAgentBlocked when creating external agent in local_only space, got %v", err)
	}

	// Internal agent succeeds in local_only space.
	pLocal, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:      fx.orgID,
		SpaceID:    fx.localSpaceID,
		Slug:       "analyst-local",
		Name:       "Local Analyst",
		Kind:       AgentKindInternal,
		Engine:     EnginePi,
		ModelAlias: "ollama/qwen3",
		PersonaMD:  "Analyze local financial docs strictly offline.",
		CreatedBy:  fx.userID,
	})
	if err != nil {
		t.Fatalf("CreateProfile internal in local_only failed: %v", err)
	}
	if pLocal.Status != ProfileStatusActive || pLocal.Kind != AgentKindInternal {
		t.Fatalf("unexpected created profile: %+v", pLocal)
	}

	// External agent succeeds in model_policy='any' space.
	pExt, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    "mcp-researcher",
		Name:    "External MCP Researcher",
		Kind:    AgentKindExternalMCP,
		Engine:  EngineMCP,
	})
	if err != nil {
		t.Fatalf("CreateProfile external in any space failed: %v", err)
	}

	// Duplicate slug conflicts.
	if _, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:  fx.orgID,
		Slug:   "analyst-local",
		Name:   "Duplicate",
		Kind:   AgentKindInternal,
		Engine: EnginePi,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on duplicate org+slug, got %v", err)
	}

	// GetProfile & ListProfiles.
	got, err := svc.GetProfile(ctx, fx.orgID, pLocal.ID)
	if err != nil || got.Slug != pLocal.Slug {
		t.Fatalf("GetProfile failed: got=%+v err=%v", got, err)
	}
	listed, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: fx.orgID})
	if err != nil || len(listed) != 2 {
		t.Fatalf("ListProfiles expected 2 profiles, got %d err=%v", len(listed), err)
	}

	// DisableProfile.
	disabled, err := svc.DisableProfile(ctx, fx.orgID, pExt.ID)
	if err != nil || disabled.Status != ProfileStatusDisabled {
		t.Fatalf("DisableProfile failed: got=%+v err=%v", disabled, err)
	}
	activeOnly, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: fx.orgID, Status: ProfileStatusActive})
	if err != nil || len(activeOnly) != 1 || activeOnly[0].ID != pLocal.ID {
		t.Fatalf("ListProfiles active filter failed: got=%+v err=%v", activeOnly, err)
	}
}

func TestParallelSynthesisThreeAgentsAndModerator_PG17(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	convID := seedConversation(t, fx, fx.spaceID, ModeParallelSynthesis)

	// Create 3 parallel panelist agents + 1 moderator in PG17.
	svcSeed := NewService(fx.pool)
	makeAgent := func(slug, name string, caps string) AgentProfile {
		p, err := svcSeed.CreateProfile(ctx, CreateProfileInput{
			OrgID:        fx.orgID,
			SpaceID:      fx.spaceID,
			Slug:         slug,
			Name:         name,
			Kind:         AgentKindInternal,
			Engine:       EnginePi,
			Capabilities: json.RawMessage(caps),
		})
		if err != nil {
			t.Fatalf("create profile %s: %v", slug, err)
		}
		return p
	}
	ag1 := makeAgent("finance-ai", "Finance AI", `{}`)
	ag2 := makeAgent("legal-ai", "Legal AI", `{}`)
	ag3 := makeAgent("supply-ai", "SupplyChain AI", `{}`)
	mod := makeAgent("chief-mod", "Chief Moderator", `{"role":"moderator"}`)

	// Track concurrent execution across the 3 panelists.
	var inFlight atomic.Int32
	var maxConcurrent atomic.Int32
	panelEntered := make(chan struct{}, 3)
	releasePanel := make(chan struct{})
	var releaseOnce sync.Once

	exec := TurnExecutorFunc(func(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
		if req.StepRole == "panelist" {
			cur := inFlight.Add(1)
			for {
				prev := maxConcurrent.Load()
				if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
					break
				}
			}
			panelEntered <- struct{}{}
			if cur >= 3 {
				releaseOnce.Do(func() { close(releasePanel) })
			}
			select {
			case <-releasePanel:
			case <-time.After(1 * time.Second):
			case <-ctx.Done():
				inFlight.Add(-1)
				return AgentTurnResponse{}, ctx.Err()
			}
			inFlight.Add(-1)
			return AgentTurnResponse{
				ContentMD:        fmt.Sprintf("Opinion from %s on %s", req.Agent.Slug, req.Prompt),
				PromptTokens:     100,
				CompletionTokens: 50,
				CostCents:        2,
			}, nil
		}

		// Moderator synthesis receives all 3 prior panelist outputs.
		if req.StepRole != "moderator_synthesis" {
			return AgentTurnResponse{}, fmt.Errorf("unexpected step role %q", req.StepRole)
		}
		if len(req.PriorOutputs) != 3 {
			return AgentTurnResponse{}, fmt.Errorf("expected 3 prior outputs for synthesis, got %d", len(req.PriorOutputs))
		}
		return AgentTurnResponse{
			ContentMD:        fmt.Sprintf("Synthesized %d panel opinions into final decision.", len(req.PriorOutputs)),
			PromptTokens:     200,
			CompletionTokens: 80,
			CostCents:        3,
		}, nil
	})

	svc := NewService(fx.pool, WithConversationRoomBridge(conversations.NewPGRoomBridge(fx.pool)), WithTurnExecutor(exec))
	res, err := svc.RunRoomTurn(ctx, RoomTurnInput{
		ConversationID:        convID,
		Mode:                  ModeParallelSynthesis,
		TriggerContent:        "Evaluate Q3 APAC expansion pricing",
		Agents:                []AgentProfile{ag1, ag2, ag3, mod},
		ModeratorID:           mod.ID,
		PersistTriggerMessage: true,
	})
	if err != nil {
		t.Fatalf("RunRoomTurn parallel_synthesis failed: %v", err)
	}
	if maxConcurrent.Load() < 3 {
		t.Fatalf("expected 3 panelists running concurrently, observed maxConcurrent=%d", maxConcurrent.Load())
	}
	if len(res.Outputs) != 3 {
		t.Fatalf("expected 3 panelist outputs (synthesis lives solely in res.Synthesis), got %d", len(res.Outputs))
	}
	if res.Synthesis == nil || res.Synthesis.AgentSlug != "chief-mod" {
		t.Fatalf("expected moderator synthesis from chief-mod, got %+v", res.Synthesis)
	}
	if res.TotalCostCents != 9 {
		t.Fatalf("expected total cost 9 cents, got %d", res.TotalCostCents)
	}

	// Verify microkernel conversation_messages persisted 1 trigger + 3 panelists + 1 summary = 5 rows with monotonic seq.
	msgs, err := NewPGConversationBridge(conversations.NewPGRoomBridge(fx.pool)).ListMessages(ctx, convID, 0, 20)
	if err != nil {
		t.Fatalf("ListMessages failed: %v", err)
	}
	if len(msgs) != 5 {
		t.Fatalf("expected 5 persisted messages in microkernel conversation_messages, got %d", len(msgs))
	}
	for i, m := range msgs {
		if m.Seq != int64(i+1) {
			t.Fatalf("expected monotonic seq %d, got %d", i+1, m.Seq)
		}
	}
	if msgs[4].MessageKind != "summary" {
		t.Fatalf("expected final message kind=summary, got %q", msgs[4].MessageKind)
	}
	var convLastSeq int64
	if err := fx.pool.QueryRow(ctx, `SELECT last_seq FROM conversations WHERE id = $1::uuid`, convID).Scan(&convLastSeq); err != nil {
		t.Fatalf("query conversations.last_seq: %v", err)
	}
	if convLastSeq != 5 {
		t.Fatalf("expected conversations.last_seq=5, got %d", convLastSeq)
	}
}

func TestAllSixOrchestrationModes(t *testing.T) {
	ctx := context.Background()
	agents := []AgentProfile{
		{ID: uuid.NewString(), Slug: "researcher", Name: "Researcher", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
		{ID: uuid.NewString(), Slug: "writer", Name: "Writer", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
		{ID: uuid.NewString(), Slug: "reviewer", Name: "Reviewer", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
	}

	t.Run("mention", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-mention",
			Mode:           ModeMention,
			TriggerContent: "Please check @writer for draft quality",
			Agents:         agents,
		})
		if err != nil {
			t.Fatalf("mention mode failed: %v", err)
		}
		if len(res.Outputs) != 1 || res.Outputs[0].AgentSlug != "writer" {
			t.Fatalf("expected only @writer to respond, got %+v", res.Outputs)
		}
	})

	t.Run("round_robin", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-rr",
			Mode:           ModeRoundRobin,
			TriggerContent: "Status standup",
			Agents:         agents,
			Rounds:         2,
			Policy:         RoomPolicy{MaxRounds: 3, MaxConsecutiveAgentTurns: 10},
		})
		if err != nil {
			t.Fatalf("round_robin mode failed: %v", err)
		}
		if len(res.Outputs) != 6 || res.RoundsExecuted != 2 {
			t.Fatalf("expected 6 outputs across 2 rounds, got %d outputs / %d rounds", len(res.Outputs), res.RoundsExecuted)
		}
	})

	t.Run("moderator", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		exec := TurnExecutorFunc(func(_ context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
			if req.StepRole == "moderator_dispatch" {
				return AgentTurnResponse{
					ContentMD:      "Assigning @reviewer to audit.",
					AssignedAgents: []string{"reviewer"},
					CostCents:      1,
				}, nil
			}
			return AgentTurnResponse{ContentMD: "Audit complete by " + req.Agent.Slug, CostCents: 1}, nil
		})
		orch := NewOrchestrator(bridge, exec)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-mod",
			Mode:           ModeModerator,
			TriggerContent: "Audit release checklist",
			Agents:         agents,
			ModeratorID:    agents[0].ID,
		})
		if err != nil {
			t.Fatalf("moderator mode failed: %v", err)
		}
		if len(res.Outputs) != 2 || res.Outputs[0].StepRole != "moderator_dispatch" || res.Outputs[1].AgentSlug != "reviewer" {
			t.Fatalf("unexpected moderator execution: %+v", res.Outputs)
		}
	})

	t.Run("debate", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-debate",
			Mode:           ModeDebate,
			TriggerContent: "Should we adopt Rust for edge workers?",
			Agents:         agents,
			Rounds:         2,
			Policy:         RoomPolicy{MaxRounds: 3, MaxConsecutiveAgentTurns: 10},
		})
		if err != nil {
			t.Fatalf("debate mode failed: %v", err)
		}
		// 2 rounds * (pro + con) = 4 debate outputs; judge lives exclusively in res.Synthesis (no duplication).
		if len(res.Outputs) != 4 || res.Synthesis == nil || res.Synthesis.StepRole != "judge" {
			t.Fatalf("expected 4 debate outputs + separate judge synthesis, got %d / %+v", len(res.Outputs), res.Synthesis)
		}
		for _, o := range res.Outputs {
			if o.StepRole == "judge" || o.StepRole == "moderator_synthesis" {
				t.Fatalf("synthesis/judge output must not be duplicated in res.Outputs: %+v", o)
			}
		}
	})

	t.Run("relay", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-relay",
			Mode:           ModeRelay,
			TriggerContent: "Produce market brief",
			Agents:         agents,
		})
		if err != nil {
			t.Fatalf("relay mode failed: %v", err)
		}
		if len(res.Outputs) != 3 {
			t.Fatalf("expected 3 relay outputs, got %d", len(res.Outputs))
		}
		wantRoles := []string{"research", "write", "review"}
		for i, want := range wantRoles {
			if res.Outputs[i].StepRole != want {
				t.Fatalf("relay step %d expected role %q, got %q", i, want, res.Outputs[i].StepRole)
			}
		}
	})
}

func TestLoopCircuitBreakerBudgetAndKillSwitch(t *testing.T) {
	ctx := context.Background()
	agentA := AgentProfile{ID: uuid.NewString(), Slug: "agent-a", Name: "Agent A", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive}
	agentB := AgentProfile{ID: uuid.NewString(), Slug: "agent-b", Name: "Agent B", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive}
	agentC := AgentProfile{ID: uuid.NewString(), Slug: "agent-c", Name: "Agent C", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive}

	t.Run("infinite agent-to-agent mention loop trips ErrLoopCircuitTripped", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		pingPongExec := TurnExecutorFunc(func(_ context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
			if req.Agent.Slug == "agent-a" {
				return AgentTurnResponse{ContentMD: "Handing off to @agent-b", Mentions: []string{"agent-b"}, CostCents: 1}, nil
			}
			return AgentTurnResponse{ContentMD: "Bouncing back to @agent-a", Mentions: []string{"agent-a"}, CostCents: 1}, nil
		})
		orch := NewOrchestrator(bridge, pingPongExec)
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-loop",
			Mode:           ModeMention,
			TriggerContent: "@agent-a start endless debate",
			Agents:         []AgentProfile{agentA, agentB},
			Policy: RoomPolicy{
				MaxAgentsPerTurn:         4,
				MaxRounds:                3,
				DailyBudgetCents:         500,
				MaxConsecutiveAgentTurns: 4,
			},
		})
		if !errors.Is(err, ErrLoopCircuitTripped) {
			t.Fatalf("expected ErrLoopCircuitTripped, got err=%v outputs=%d", err, len(res.Outputs))
		}
		if len(res.Outputs) > 4 {
			t.Fatalf("loop breaker failed to cap turns at 4, got %d", len(res.Outputs))
		}
	})

	t.Run("daily_budget_cents trips ErrBudgetExceeded", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		expensiveExec := TurnExecutorFunc(func(_ context.Context, _ AgentTurnRequest) (AgentTurnResponse, error) {
			return AgentTurnResponse{ContentMD: "Expensive reply", CostCents: 120}, nil
		})
		orch := NewOrchestrator(bridge, expensiveExec)
		_, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID:  "room-budget",
			Mode:            ModeRelay,
			TriggerContent:  "Run expensive relay",
			Agents:          []AgentProfile{agentA, agentB},
			SpentTodayCents: 50,
			Policy:          RoomPolicy{DailyBudgetCents: 100},
		})
		if !errors.Is(err, ErrBudgetExceeded) {
			t.Fatalf("expected ErrBudgetExceeded, got %v", err)
		}
	})

	t.Run("local_only blocks external agent inside RunRoomTurn", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		extAgent := AgentProfile{ID: uuid.NewString(), Slug: "ext-bot", Name: "Ext Bot", Kind: AgentKindExternalMCP, Engine: EngineMCP, Status: ProfileStatusActive}
		_, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID:   "room-local-only",
			SpaceModelPolicy: SpaceModelPolicyLocalOnly,
			Mode:             ModeMention,
			TriggerContent:   "@ext-bot hello",
			Agents:           []AgentProfile{agentA, extAgent},
		})
		if !errors.Is(err, ErrExternalAgentBlocked) {
			t.Fatalf("expected ErrExternalAgentBlocked, got %v", err)
		}
	})

	t.Run("max_agents_per_turn and max_rounds hard guardrails", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		orch := NewOrchestrator(bridge, nil)
		fiveAgents := []AgentProfile{
			agentA, agentB, agentC,
			{ID: uuid.NewString(), Slug: "agent-d", Name: "Agent D", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
			{ID: uuid.NewString(), Slug: "agent-e", Name: "Agent E", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
		}
		res, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-cap",
			Mode:           ModeRelay,
			TriggerContent: "Relay across 5 agents with default max_agents_per_turn=4",
			Agents:         fiveAgents,
		})
		if err != nil {
			t.Fatalf("relay with 5 agents failed: %v", err)
		}
		if len(res.Outputs) != DefaultMaxAgentsPerTurn || res.TruncatedAgents != 1 {
			t.Fatalf("expected %d outputs and 1 truncated agent, got %d / %d", DefaultMaxAgentsPerTurn, len(res.Outputs), res.TruncatedAgents)
		}
		if _, err := orch.RunRoomTurn(ctx, RoomTurnInput{
			ConversationID: "room-cap",
			Mode:           ModeRoundRobin,
			TriggerContent: "Too many rounds",
			Agents:         []AgentProfile{agentA, agentB},
			Rounds:         DefaultMaxRounds + 1,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput when Rounds > max_rounds, got %v", err)
		}
	})

	t.Run("StopRoom Kill Switch cancels concurrent agents within <=3s", func(t *testing.T) {
		bridge := NewMemoryConversationBridge()
		started := make(chan struct{}, 3)
		blockingExec := TurnExecutorFunc(func(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
			started <- struct{}{}
			<-ctx.Done()
			return AgentTurnResponse{}, ctx.Err()
		})
		orch := NewOrchestrator(bridge, blockingExec)

		turnErrCh := make(chan error, 1)
		go func() {
			_, err := orch.RunRoomTurn(ctx, RoomTurnInput{
				ConversationID: "room-kill",
				Mode:           ModeParallelSynthesis,
				TriggerContent: "Long running parallel analysis",
				Agents:         []AgentProfile{agentA, agentB, agentC},
			})
			turnErrCh <- err
		}()

		for i := 0; i < 3; i++ {
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for parallel agent %d to start", i+1)
			}
		}

		stopRes := orch.StopRoom("room-kill")
		if !stopRes.AllStopped || stopRes.CancelledCount != 1 {
			t.Fatalf("unexpected StopRoom result: %+v", stopRes)
		}
		if stopRes.ElapsedMs > 3000 {
			t.Fatalf("Kill Switch exceeded 3s SLA: %dms", stopRes.ElapsedMs)
		}

		select {
		case err := <-turnErrCh:
			if !errors.Is(err, ErrRoomStopped) {
				t.Fatalf("expected RunRoomTurn to return ErrRoomStopped, got %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("RunRoomTurn did not exit after StopRoom")
		}
	})
}

func TestOmnichannelHistoryImportIdempotencyAndPromoteToKB_PG17(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	chunkIdx := ragpgvector.NewStore(fx.pool, nil)
	svc := NewService(fx.pool, WithConversationRoomBridge(conversations.NewPGRoomBridge(fx.pool)))
	svc.SetChunkIndex(chunkIdx)

	// 1. Contact key source prefix prevents cross-channel mis-merging.
	ckWeChat := NormalizeContactKey("wechat", "Alice Chen")
	ckSlack := NormalizeContactKey("slack", "Alice Chen")
	if ckWeChat == ckSlack || !strings.HasPrefix(ckWeChat, "wechat:") || !strings.HasPrefix(ckSlack, "slack:") {
		t.Fatalf("expected distinct prefixed contact keys, got %q vs %q", ckWeChat, ckSlack)
	}

	// 2. Enforce max import size ceiling.
	_, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID:  fx.spaceID,
		Format:   FormatWhatsAppTXT,
		Title:    "Oversized",
		RawText:  strings.Repeat("x", 2048),
		MaxBytes: 512,
	})
	if !errors.Is(err, ErrImportTooLarge) {
		t.Fatalf("expected ErrImportTooLarge, got %v", err)
	}

	// 3. WhatsApp .txt export: import twice -> idempotent merge & 0 duplicates.
	whatsappRaw := strings.Join([]string{
		"[12/03/2026, 09:00:00] Messages and calls are end-to-end encrypted.",
		"[12/03/2026, 09:05:12] Alice Buyer: Hi team, please quote FOB Shenzhen for 5000 units of Solar Inverter X900.",
		"Delivery target is May 2026.",
		"[12/03/2026, 09:08:45] Bob Sales: Noted! Unit price is $142.50 FOB Shenzhen with 30-day warranty extension.",
	}, "\n")

	waFirst, err := svc.ImportHistory(ctx, ImportInput{
		SpaceSlug: fx.spaceSlug,
		OrgID:     fx.orgID,
		OwnerID:   fx.userID,
		Format:    FormatWhatsAppTXT,
		Title:     "Solar Inverter Quote Thread",
		RawText:   whatsappRaw,
	})
	if err != nil {
		t.Fatalf("WhatsApp first import failed: %v", err)
	}
	if waFirst.TotalParsed != 3 || waFirst.ImportedCount != 3 || waFirst.SkippedCount != 0 {
		t.Fatalf("unexpected WhatsApp first import stats: %+v", waFirst)
	}

	waSecond, err := svc.ImportHistory(ctx, ImportInput{
		SpaceSlug: fx.spaceSlug,
		OrgID:     fx.orgID,
		OwnerID:   fx.userID,
		Format:    FormatWhatsAppTXT,
		Title:     "Solar Inverter Quote Thread",
		RawText:   whatsappRaw,
	})
	if err != nil {
		t.Fatalf("WhatsApp second import failed: %v", err)
	}
	if waSecond.ConversationID != waFirst.ConversationID {
		t.Fatalf("expected idempotent conversation merge, got %s vs %s", waSecond.ConversationID, waFirst.ConversationID)
	}
	if waSecond.ImportedCount != 0 || waSecond.SkippedCount != 3 {
		t.Fatalf("expected 0 imported and 3 skipped on duplicate import, got %+v", waSecond)
	}
	if waSecond.ImportedSeqs == nil || len(waSecond.ImportedSeqs) != 0 {
		t.Fatalf("expected non-nil empty ImportedSeqs slice, got %#v", waSecond.ImportedSeqs)
	}

	// Verify raw imported chat messages are NOT vectorized into document_chunks by default.
	var chunkCountBefore int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = 'conv'
	`, fx.spaceID).Scan(&chunkCountBefore); err != nil {
		t.Fatalf("count document_chunks before promote: %v", err)
	}
	if chunkCountBefore != 0 {
		t.Fatalf("raw chat messages must not be vectorized by default, found %d chunks", chunkCountBefore)
	}

	// 4. Telegram Desktop result.json export: idempotent double import (handles mixed text entity arrays).
	telegramJSON := `{
		"name": "APAC Distributors",
		"type": "private_group",
		"id": 987654321,
		"messages": [
			{"id": 101, "type": "message", "date": "2026-03-14T10:00:00", "from": "Kenji", "from_id": "user101", "text": "Confirmed Tokyo distributor order."},
			{"id": 102, "type": "message", "date": "2026-03-14T10:05:00", "from": "Mei", "from_id": "user102", "text": ["See spec: ", {"type": "link", "text": "https://example.com/spec-v2"}]}
		]
	}`
	tg1, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatTelegramJSON,
		RawText: telegramJSON,
	})
	if err != nil || tg1.ImportedCount != 2 || tg1.SourceDriver != "telegram" {
		t.Fatalf("Telegram first import failed: res=%+v err=%v", tg1, err)
	}
	tg2, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatTelegramJSON,
		RawText: telegramJSON,
	})
	if err != nil || tg2.ConversationID != tg1.ConversationID || tg2.ImportedCount != 0 || tg2.SkippedCount != 2 {
		t.Fatalf("Telegram second import not idempotent: res=%+v err=%v", tg2, err)
	}

	// 5. WeChat user-exported JSON & CSV (0 lines of unofficial reverse-engineering): idempotent double import.
	wechatJSON := `{
		"chat_name": "华南大客户张总",
		"thread_id": "wx_thread_001",
		"messages": [
			{"msg_id": "wx1", "sender": "张总", "sender_id": "wxid_zhang", "content": "下周三签年度框架合同", "timestamp": "2026-03-15 11:20:00"},
			{"msg_id": "wx2", "sender": "销售小李", "sender_id": "wxid_li", "content": "收到，我把合同终版发您确认", "timestamp": "2026-03-15 11:22:00"}
		]
	}`
	wx1, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatWeChatJSON,
		RawText: wechatJSON,
	})
	if err != nil || wx1.ImportedCount != 2 || !strings.HasPrefix(wx1.ContactKey, "wechat:") {
		t.Fatalf("WeChat JSON first import failed: res=%+v err=%v", wx1, err)
	}
	wx2, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatWeChatJSON,
		RawText: wechatJSON,
	})
	if err != nil || wx2.ConversationID != wx1.ConversationID || wx2.ImportedCount != 0 || wx2.SkippedCount != 2 {
		t.Fatalf("WeChat JSON second import not idempotent: res=%+v err=%v", wx2, err)
	}

	// Also verify WeChat user-exported CSV support.
	wechatCSV := "id,sender,content,timestamp\ncsv1,王经理,报价单已确认,2026-03-16 09:00:00\ncsv2,李助理,好的马上安排发货,2026-03-16 09:05:00\n"
	wxCSV, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatWeChatJSON,
		Title:   "WeChat CSV Order",
		RawText: wechatCSV,
	})
	if err != nil || wxCSV.ImportedCount != 2 {
		t.Fatalf("WeChat CSV import failed: res=%+v err=%v", wxCSV, err)
	}

	// 6. Slack JSON export: idempotent double import.
	slackJSON := `{
		"channel": "deal-desk",
		"channel_id": "C09DEAL",
		"messages": [
			{"type": "message", "user": "U01", "user_profile": {"display_name": "Claire"}, "text": "Approved 12% volume discount.", "ts": "1773561600.000100"}
		]
	}`
	sl1, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatSlackJSON,
		RawText: slackJSON,
	})
	if err != nil || sl1.ImportedCount != 1 || sl1.SourceDriver != "slack" {
		t.Fatalf("Slack first import failed: res=%+v err=%v", sl1, err)
	}
	sl2, err := svc.ImportHistory(ctx, ImportInput{
		SpaceID: fx.spaceID,
		Format:  FormatSlackJSON,
		RawText: slackJSON,
	})
	if err != nil || sl2.ConversationID != sl1.ConversationID || sl2.ImportedCount != 0 || sl2.SkippedCount != 1 {
		t.Fatalf("Slack second import not idempotent: res=%+v err=%v", sl2, err)
	}

	// 7. Promote curated WhatsApp quote message (seq=3) into polymorphic document_chunks.
	promoted, err := svc.PromoteMessageToKB(ctx, waFirst.ConversationID, 3, nil)
	if err != nil {
		t.Fatalf("PromoteMessageToKB failed: %v", err)
	}
	wantURI := fmt.Sprintf("fdb://%s/conv/msg/%s/3", fx.spaceSlug, waFirst.ConversationID)
	if promoted.SourceProvider != "conv" || promoted.SourceKind != "chat" || promoted.SourceURI != wantURI {
		t.Fatalf("unexpected promoted metadata: %+v (want URI %s)", promoted, wantURI)
	}

	// Verify promoted message is immediately searchable via microkernel kb.SearchService.
	searchSvc := kb.NewSearchServiceWithIndex(fx.pool, chunkIdx)
	hits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.spaceID},
		Query:           "Shenzhen warranty",
		SourceProviders: []string{"conv"},
		SourceKinds:     []string{"chat"},
		TopK:            5,
	})
	if err != nil {
		t.Fatalf("kb.SearchService.Search for promoted chat message failed: %v", err)
	}
	if len(hits) != 1 || hits[0].SourceURI != wantURI {
		t.Fatalf("expected 1 search hit with URI %s, got %+v", wantURI, hits)
	}
}

func TestParallelSynthesisNoDuplicationAndMessageObserver(t *testing.T) {
	ctx := context.Background()
	bridge := NewMemoryConversationBridge()

	var observed []RoomMessage
	var obsMu sync.Mutex
	svc := NewService(nil,
		WithConversationBridge(bridge),
		WithMessageObserver(func(_ context.Context, msg RoomMessage) {
			obsMu.Lock()
			observed = append(observed, msg)
			obsMu.Unlock()
		}),
	)

	agents := []AgentProfile{
		{ID: uuid.NewString(), Slug: "analyst", Name: "Analyst", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
		{ID: uuid.NewString(), Slug: "counsel", Name: "Counsel", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
		{ID: uuid.NewString(), Slug: "chair", Name: "Chair", Kind: AgentKindInternal, Engine: EnginePi, Status: ProfileStatusActive},
	}

	res, err := svc.RunRoomTurn(ctx, RoomTurnInput{
		OrgID:                 uuid.NewString(),
		ConversationID:        "room-obs-1",
		Mode:                  ModeParallelSynthesis,
		TriggerContent:        "Review enterprise contract terms",
		Agents:                agents,
		ModeratorID:           agents[2].ID,
		PersistTriggerMessage: true,
	})
	if err != nil {
		t.Fatalf("RunRoomTurn failed: %v", err)
	}
	if len(res.Outputs) != 2 {
		t.Fatalf("expected 2 panelist outputs (no duplicate synthesis), got %d", len(res.Outputs))
	}
	if res.Synthesis == nil || res.Synthesis.AgentSlug != "chair" || res.Synthesis.StepRole != "moderator_synthesis" {
		t.Fatalf("expected separate synthesis from chair, got %+v", res.Synthesis)
	}
	for _, o := range res.Outputs {
		if o.Message.Seq == res.Synthesis.Message.Seq {
			t.Fatalf("synthesis message seq=%d was duplicated in res.Outputs", o.Message.Seq)
		}
	}

	obsMu.Lock()
	defer obsMu.Unlock()
	// 1 trigger + 2 panelists + 1 synthesis = 4 observed messages
	if len(observed) != 4 {
		t.Fatalf("expected 4 observed room messages for SSE fan-out, got %d", len(observed))
	}
	if observed[3].MessageKind != "summary" || observed[3].Seq != 4 {
		t.Fatalf("expected final observed message to be seq=4 summary, got %+v", observed[3])
	}
}
