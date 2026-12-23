package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestRealTurnExecutor_RunnerAndGatewayRouting(t *testing.T) {
	ctx := context.Background()

	// 1. Runner callback handles ACP/Pi turn and enforces BYOS zero cash cost.
	var capturedPrompt string
	exec := NewRealTurnExecutor(RealTurnExecutorConfig{
		RunWithRunner: func(_ context.Context, req AgentTurnRequest, prompt string) (AgentTurnResponse, error) {
			capturedPrompt = prompt
			if req.Agent.Engine == "acp:dsh" {
				return AgentTurnResponse{
					ContentMD:        "Reviewed architecture; handing off to @qa-bot",
					PromptTokens:     120,
					CompletionTokens: 45,
					CostCents:        99, // Must be zeroed for BYOS!
					RunID:            "run-acp-1",
				}, nil
			}
			return AgentTurnResponse{}, ErrRunnerNotApplicable
		},
		CompleteWithGateway: func(_ context.Context, req AgentTurnRequest, sys, user string) (AgentTurnResponse, error) {
			return AgentTurnResponse{
				ContentMD:        "Gateway answer for " + req.Agent.Slug,
				PromptTokens:     60,
				CompletionTokens: 30,
				CostCents:        2,
			}, nil
		},
	})

	byosResp, err := exec.ExecuteTurn(ctx, AgentTurnRequest{
		Mode:     ModeModerator,
		Round:    1,
		StepRole: StepRoleModeratorDispatch,
		Agent: AgentProfile{
			Slug:        "arch-dsh",
			Name:        "DSH Architect",
			Engine:      EngineACPDSH,
			BillingMode: BillingModeBYOS,
			PersonaMD:   "Focus on simplicity",
		},
		Prompt: "Design the compute mesh",
	})
	if err != nil {
		t.Fatalf("BYOS runner turn failed: %v", err)
	}
	if byosResp.CostCents != 0 {
		t.Fatalf("expected BYOS CostCents=0, got %d", byosResp.CostCents)
	}
	if len(byosResp.AssignedAgents) != 1 || byosResp.AssignedAgents[0] != "qa-bot" {
		t.Fatalf("expected assigned agent qa-bot, got %+v", byosResp.AssignedAgents)
	}
	if !strings.Contains(capturedPrompt, "Focus on simplicity") || !strings.Contains(capturedPrompt, "As moderator, decide which agents should speak next") {
		t.Fatalf("expected persona and moderator dispatch prompt, got %q", capturedPrompt)
	}

	// Verify debate StepRole prompts match orchestrator roles ("pro" / "con").
	if p := BuildAgentSystemPrompt(AgentTurnRequest{Mode: ModeDebate, Round: 1, StepRole: StepRolePro, Agent: AgentProfile{Slug: "a"}}); !strings.Contains(p, "Argue constructively in favor") {
		t.Fatalf("expected pro debate prompt, got %q", p)
	}
	if p := BuildAgentSystemPrompt(AgentTurnRequest{Mode: ModeDebate, Round: 1, StepRole: StepRoleCon, Agent: AgentProfile{Slug: "b"}}); !strings.Contains(p, "Challenge the proposition critically") {
		t.Fatalf("expected con debate prompt, got %q", p)
	}

	// 2. When runner returns ErrRunnerNotApplicable, falls through to CompleteWithGateway.
	gwResp, err := exec.ExecuteTurn(ctx, AgentTurnRequest{
		Mode:     ModeMention,
		Round:    1,
		StepRole: StepRoleResponder,
		Agent: AgentProfile{
			Slug:        "helper",
			Name:        "Helper",
			Engine:      EnginePi,
			BillingMode: BillingModeBYOK,
		},
		Prompt: "Summarize",
	})
	if err != nil {
		t.Fatalf("gateway fallthrough failed: %v", err)
	}
	if gwResp.ContentMD != "Gateway answer for helper" || gwResp.CostCents != 2 {
		t.Fatalf("unexpected gateway response: %+v", gwResp)
	}

	// 3. No backend configured: errors when AllowFallback=false, falls back to DeterministicTurnExecutor when true.
	strictExec := NewRealTurnExecutor(RealTurnExecutorConfig{AllowFallback: false})
	if _, err := strictExec.ExecuteTurn(ctx, AgentTurnRequest{Agent: AgentProfile{Slug: "a", Engine: EnginePi}}); !errors.Is(err, ErrRunnerNotApplicable) {
		t.Fatalf("expected ErrRunnerNotApplicable when strict and unconfigured, got %v", err)
	}

	fallbackExec := NewRealTurnExecutor(RealTurnExecutorConfig{AllowFallback: true})
	fbResp, err := fallbackExec.ExecuteTurn(ctx, AgentTurnRequest{
		Agent:  AgentProfile{Slug: "a", Name: "Alpha", Engine: EnginePi},
		Prompt: "Hello fallback",
	})
	if err != nil || fbResp.ContentMD == "" {
		t.Fatalf("expected deterministic fallback output, got resp=%+v err=%v", fbResp, err)
	}
}

func TestAgentProfiles_FabricEngineBillingAndNodeSelector(t *testing.T) {
	fx := openTestPG(t)
	pool, orgID, anySpaceID, localSpaceID := fx.pool, fx.orgID, fx.spaceID, fx.localSpaceID
	ctx := context.Background()
	svc := NewService(pool)
	suffix := uuid.NewString()[:8]

	// Create profile with dynamic acp:dsh engine, byos_subscription, and node_selector in "any" space.
	p, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:        orgID,
		SpaceID:      anySpaceID,
		Slug:         "dsh-coder-" + suffix,
		Name:         "DSH Coder",
		Kind:         AgentKindExternalACP,
		Engine:       EngineACPDSH,
		BillingMode:  BillingModeBYOS,
		NodeSelector: json.RawMessage(`{"node_slug":"alice-macbook"}`),
	})
	if err != nil {
		t.Fatalf("CreateProfile acp:dsh failed: %v", err)
	}
	if p.Engine != EngineACPDSH || p.BillingMode != BillingModeBYOS || ExtractTargetNodeSlug(p.NodeSelector) != "alice-macbook" {
		t.Fatalf("unexpected created profile: %+v", p)
	}

	// Create profile with cli:* engine.
	cliProf, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:       orgID,
		SpaceID:     anySpaceID,
		Slug:        "custom-cli-" + suffix,
		Name:        "Custom CLI",
		Kind:        AgentKindExternalACP,
		Engine:      "cli:custom_tool-1",
		BillingMode: BillingModeLocalFree,
	})
	if err != nil {
		t.Fatalf("CreateProfile cli:* failed: %v", err)
	}
	if cliProf.Engine != "cli:custom_tool-1" || cliProf.BillingMode != BillingModeLocalFree {
		t.Fatalf("unexpected cli profile: %+v", cliProf)
	}

	// Update billing_mode and node_selector.
	newBilling := BillingModeBYOK
	updated, err := svc.UpdateProfile(ctx, orgID, p.ID, UpdateProfileInput{
		BillingMode:  &newBilling,
		NodeSelector: json.RawMessage(`{"node_slug":"gpu-cluster"}`),
	})
	if err != nil {
		t.Fatalf("UpdateProfile failed: %v", err)
	}
	if updated.BillingMode != BillingModeBYOK || ExtractTargetNodeSlug(updated.NodeSelector) != "gpu-cluster" {
		t.Fatalf("unexpected updated profile: %+v", updated)
	}

	// local_only space must block BYOS even on internal kind.
	if _, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:       orgID,
		SpaceID:     localSpaceID,
		Slug:        "byos-blocked-" + suffix,
		Name:        "BYOS Blocked",
		Kind:        AgentKindInternal,
		Engine:      EnginePi,
		BillingMode: BillingModeBYOS,
	}); !errors.Is(err, ErrExternalAgentBlocked) {
		t.Fatalf("expected ErrExternalAgentBlocked for BYOS in local_only space, got %v", err)
	}
}
