package apibridge

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
)

type stubRoomBridge struct {
	runnerErr   error
	gatewayResp contracts.AgentRoomTurnResponse
	fallback    contracts.AgentRoomTurnResponse
}

func (s stubRoomBridge) RunWithRunner(_ context.Context, _ contracts.AgentRoomTurnRequest, _ string) (contracts.AgentRoomTurnResponse, error) {
	if s.runnerErr != nil {
		return contracts.AgentRoomTurnResponse{}, s.runnerErr
	}
	return contracts.AgentRoomTurnResponse{ContentMD: "runner-ok"}, nil
}

func (s stubRoomBridge) CompleteWithGateway(_ context.Context, _ contracts.AgentRoomTurnRequest, _, _ string) (contracts.AgentRoomTurnResponse, error) {
	return s.gatewayResp, nil
}

func (s stubRoomBridge) BuildGroundedFallback(_ context.Context, _ contracts.AgentRoomTurnRequest) (contracts.AgentRoomTurnResponse, error) {
	return s.fallback, nil
}

func TestWorkspaceDecoupleBridges_NilSafetyAndRoundtrip(t *testing.T) {
	ctx := context.Background()

	if NewProjectContextPackContributor(nil, nil) != nil {
		t.Fatalf("expected nil ProjectContextPackContributor for nil service")
	}
	if NewSkillCatalog(nil) != nil {
		t.Fatalf("expected nil SkillCatalog for nil service")
	}
	if NewAgentRoomTurnExecutor(nil) != nil {
		t.Fatalf("expected nil AgentRoomTurnExecutor for nil bridge")
	}
	if NewAgentRoomMessageObserver(nil) != nil {
		t.Fatalf("expected nil AgentRoomMessageObserver for nil publisher")
	}
	if AdaptProjectEvidenceFetcher(nil) != nil || AdaptProjectContextPackRenderer(nil) != nil {
		t.Fatalf("expected nil adapters for nil funcs")
	}

	// AdaptProjectContextPackRenderer converts ContextPack -> ContextPackDocument -> Markdown.
	render := AdaptProjectContextPackRenderer(func(doc *contracts.ContextPackDocument) string {
		if doc == nil || len(doc.Sections) == 0 {
			return ""
		}
		return doc.Sections[0].Items[0].Title
	})
	gotMD := render(&modprojects.ContextPack{
		L1Invariants: []string{"inv1"},
		Sections: []modprojects.ContextSection{{
			Key:   "brief",
			Title: "Brief",
			Items: []modprojects.ContextItem{{Title: "Spec Alpha", Content: "details"}},
		}},
	})
	if gotMD != "Spec Alpha" {
		t.Fatalf("AdaptProjectContextPackRenderer: got %q, want %q", gotMD, "Spec Alpha")
	}

	// AdaptProjectEvidenceFetcher forwards neutral evidence items to projects.ContextItem.
	evFactory := AdaptProjectEvidenceFetcher(func() contracts.ContextEvidenceFetcher {
		return func(_ context.Context, orgID, spaceID, query string) ([]contracts.ContextEvidenceItem, error) {
			return []contracts.ContextEvidenceItem{{
				ID:       "c1",
				Title:    orgID + "/" + spaceID + "/" + query,
				Citation: "fdb://s/vfs/file/a.md",
			}}, nil
		}
	})
	evItems, err := evFactory()(ctx, &modprojects.Project{OrgID: "o1", SpaceID: "s1"}, nil, "roadmap")
	if err != nil || len(evItems) != 1 || evItems[0].Title != "o1/s1/roadmap" || evItems[0].Authority != modprojects.AuthorityInferred {
		t.Fatalf("AdaptProjectEvidenceFetcher: got %+v err=%v", evItems, err)
	}

	// NewAgentRoomTurnExecutor maps ErrAgentRoomRunnerNotApplicable -> falls through to Gateway.
	exec := NewAgentRoomTurnExecutor(stubRoomBridge{
		runnerErr:   contracts.ErrAgentRoomRunnerNotApplicable,
		gatewayResp: contracts.AgentRoomTurnResponse{ContentMD: "gateway-ok", Mentions: []string{"qa"}},
	})
	resp, err := exec.ExecuteTurn(ctx, modagentrooms.AgentTurnRequest{
		OrgID:    "o1",
		SpaceID:  "s1",
		StepRole: modagentrooms.StepRoleModeratorDispatch,
		Prompt:   "review",
		Agent: modagentrooms.AgentProfile{
			ID:           "a1",
			Slug:         "lead",
			Name:         "Lead",
			NodeSelector: json.RawMessage(`{"node_slug":"gpu-1"}`),
		},
	})
	if err != nil || resp.ContentMD != "gateway-ok" || len(resp.AssignedAgents) != 1 {
		t.Fatalf("NewAgentRoomTurnExecutor: got %+v err=%v", resp, err)
	}

	// Verify sentinel error mapping directly.
	if _, err := fromContractRoomResponse(contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable); !errors.Is(err, modagentrooms.ErrRunnerNotApplicable) {
		t.Fatalf("expected ErrRunnerNotApplicable, got %v", err)
	}

	// NewAgentRoomMessageObserver forwards converted RoomMessage.
	var seenConv string
	obs := NewAgentRoomMessageObserver(func(_ context.Context, msg contracts.AgentRoomMessage) {
		seenConv = msg.ConversationID
	})
	obs(ctx, modagentrooms.RoomMessage{ConversationID: "conv-99"})
	if seenConv != "conv-99" {
		t.Fatalf("NewAgentRoomMessageObserver: got %q, want conv-99", seenConv)
	}
}
