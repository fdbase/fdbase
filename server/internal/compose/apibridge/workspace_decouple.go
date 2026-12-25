package apibridge

import (
	"context"
	"errors"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
)

// --- Project Context Pack Contributor & Evidence Adapters (ADR-0006 P2) ---

type projectContextPackContributor struct {
	svc    *modprojects.Service
	render func(*contracts.ContextPackDocument) string
}

// NewProjectContextPackContributor adapts mod-projects into contracts.ContextPackContributor
// for dynamic discovery inside compose/aiwiring via Cordis Container.
func NewProjectContextPackContributor(
	svc *modprojects.Service,
	render func(*contracts.ContextPackDocument) string,
) contracts.ContextPackContributor {
	if svc == nil {
		return nil
	}
	return &projectContextPackContributor{svc: svc, render: render}
}

func (c *projectContextPackContributor) BuildContextPackMarkdown(ctx context.Context, req contracts.ContextPackRequest) (string, error) {
	if c == nil || c.svc == nil || strings.TrimSpace(req.ProjectID) == "" {
		return "", nil
	}
	proj, err := c.svc.GetProject(ctx, req.ProjectID)
	if err != nil || proj == nil {
		return "", nil
	}
	if strings.TrimSpace(req.SpaceID) != "" && proj.SpaceID != req.SpaceID {
		return "", nil
	}
	if proj.Visibility == modprojects.VisibilityPrivate && strings.TrimSpace(req.CallerUserID) != "" {
		role := strings.TrimSpace(req.CallerRole)
		if role == "" {
			role = "member"
		}
		if ok, cErr := c.svc.CanReadProject(ctx, req.CallerUserID, role, "read", proj.ID); cErr != nil || !ok {
			return "", nil
		}
	}
	budget := req.BudgetTokens
	if budget <= 0 {
		budget = 4000
	}
	pack, err := c.svc.AssembleContextPack(ctx, modprojects.AssembleInput{
		ProjectID:       proj.ID,
		Query:           req.Query,
		BudgetTokens:    budget,
		EvidenceFetcher: adaptSingleEvidenceFetcher(req.EvidenceFetcher),
	})
	if err != nil || pack == nil || c.render == nil {
		return "", nil
	}
	return c.render(ToContextPackDocument(pack)), nil
}

// ToContextPackDocument converts a concrete projects.ContextPack into a neutral contracts.ContextPackDocument.
func ToContextPackDocument(pack *modprojects.ContextPack) *contracts.ContextPackDocument {
	if pack == nil {
		return nil
	}
	sections := make([]contracts.ContextPackSection, 0, len(pack.Sections))
	for _, sec := range pack.Sections {
		items := make([]contracts.ContextEvidenceItem, 0, len(sec.Items))
		for _, it := range sec.Items {
			items = append(items, contracts.ContextEvidenceItem{
				ID:        it.ID,
				Kind:      it.Kind,
				Title:     it.Title,
				Content:   it.Content,
				Citation:  it.Citation,
				Authority: it.Authority,
				Freshness: it.Freshness,
				SourceRev: it.SourceRev,
			})
		}
		sections = append(sections, contracts.ContextPackSection{
			Key:   sec.Key,
			Title: sec.Title,
			Items: items,
		})
	}
	return &contracts.ContextPackDocument{
		L1Invariants: pack.L1Invariants,
		Sections:     sections,
	}
}

func adaptSingleEvidenceFetcher(fetcher contracts.ContextEvidenceFetcher) modprojects.EvidenceFetcher {
	if fetcher == nil {
		return nil
	}
	return func(ctx context.Context, proj *modprojects.Project, _ []modprojects.ProjectLink, query string) ([]modprojects.ContextItem, error) {
		if proj == nil {
			return nil, nil
		}
		rawItems, err := fetcher(ctx, proj.OrgID, proj.SpaceID, query)
		if err != nil || len(rawItems) == 0 {
			return nil, err
		}
		items := make([]modprojects.ContextItem, 0, len(rawItems))
		for _, it := range rawItems {
			authLevel := it.Authority
			if authLevel == "" {
				authLevel = modprojects.AuthorityInferred
			}
			fresh := it.Freshness
			if fresh == "" {
				fresh = modprojects.FreshnessFresh
			}
			items = append(items, modprojects.ContextItem{
				ID:        it.ID,
				Kind:      it.Kind,
				Title:     it.Title,
				Content:   it.Content,
				Citation:  it.Citation,
				Authority: authLevel,
				Freshness: fresh,
				SourceRev: it.SourceRev,
			})
		}
		return items, nil
	}
}

// AdaptProjectEvidenceFetcher bridges aiwiring's neutral ContextEvidenceFetcher factory
// into the projects.EvidenceFetcher factory expected by toolproviders.ProjectsProvider.
func AdaptProjectEvidenceFetcher(fn func() contracts.ContextEvidenceFetcher) func() modprojects.EvidenceFetcher {
	if fn == nil {
		return nil
	}
	return func() modprojects.EvidenceFetcher {
		return adaptSingleEvidenceFetcher(fn())
	}
}

// AdaptProjectContextPackRenderer bridges aiwiring.RenderContextPackMarkdown into the
// projects.ContextPack renderer callback expected by toolproviders.ProjectsProvider.
func AdaptProjectContextPackRenderer(render func(*contracts.ContextPackDocument) string) func(*modprojects.ContextPack) string {
	if render == nil {
		return nil
	}
	return func(pack *modprojects.ContextPack) string {
		return render(ToContextPackDocument(pack))
	}
}

// --- DevStudio Skill Catalog Reader Adapter (ADR-0006 P2) ---

type skillCatalogAdapter struct {
	svc *moddevstudio.Service
}

// NewSkillCatalog adapts devstudio.Service into contracts.SkillCatalogReader.
func NewSkillCatalog(svc *moddevstudio.Service) contracts.SkillCatalogReader {
	if svc == nil {
		return nil
	}
	return &skillCatalogAdapter{svc: svc}
}

func (a *skillCatalogAdapter) ListEnabledSkills(ctx context.Context, orgID, spaceID string, limit int) ([]contracts.SkillEntry, error) {
	if a == nil || a.svc == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 100
	}
	skills, err := a.svc.ListSkills(ctx, moddevstudio.ListSkillsFilter{
		OrgID:       orgID,
		SpaceID:     spaceID,
		EnabledOnly: true,
		Limit:       limit,
	})
	if err != nil {
		return nil, err
	}
	out := make([]contracts.SkillEntry, 0, len(skills))
	for _, sk := range skills {
		out = append(out, contracts.SkillEntry{
			Slug:        sk.Slug,
			Name:        sk.Name,
			Description: sk.Description,
			ContentMD:   sk.ContentMD,
		})
	}
	return out, nil
}

// --- Agent Rooms Turn Executor & Message Observer Adapters (ADR-0006 P2) ---

func toContractRoomRequest(req modagentrooms.AgentTurnRequest) contracts.AgentRoomTurnRequest {
	hist := make([]contracts.AgentRoomMessage, 0, len(req.History))
	for _, m := range req.History {
		hist = append(hist, toContractRoomMessage(m))
	}
	priors := make([]contracts.AgentRoomPriorOutput, 0, len(req.PriorOutputs))
	for _, p := range req.PriorOutputs {
		priors = append(priors, contracts.AgentRoomPriorOutput{
			Round:     p.Round,
			StepRole:  p.StepRole,
			AgentID:   p.AgentID,
			AgentSlug: p.AgentSlug,
			AgentName: p.AgentName,
			ContentMD: p.ContentMD,
		})
	}
	return contracts.AgentRoomTurnRequest{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		ConversationID: req.ConversationID,
		Mode:           req.Mode,
		Round:          req.Round,
		StepRole:       req.StepRole,
		Prompt:         req.Prompt,
		Agent: contracts.AgentProfileBridgeSnapshot{
			ID:             req.Agent.ID,
			OrgID:          req.Agent.OrgID,
			SpaceID:        req.Agent.SpaceID,
			Slug:           req.Agent.Slug,
			Name:           req.Agent.Name,
			Kind:           req.Agent.Kind,
			Engine:         req.Agent.Engine,
			ModelAlias:     req.Agent.ModelAlias,
			BillingMode:    req.Agent.BillingMode,
			AvatarRef:      req.Agent.AvatarRef,
			PersonaMD:      req.Agent.PersonaMD,
			TargetNodeSlug: modagentrooms.ExtractTargetNodeSlug(req.Agent.NodeSelector),
			ToolScope:      req.Agent.ToolScope,
			DefaultPolicy:  req.Agent.DefaultPolicy,
			NodeSelector:   req.Agent.NodeSelector,
		},
		History:      hist,
		PriorOutputs: priors,
	}
}

func toContractRoomMessage(rm modagentrooms.RoomMessage) contracts.AgentRoomMessage {
	return contracts.AgentRoomMessage{
		ID:                  rm.ID,
		ConversationID:      rm.ConversationID,
		Seq:                 rm.Seq,
		ExternalMessageID:   rm.ExternalMessageID,
		Direction:           rm.Direction,
		SenderParticipantID: rm.SenderParticipantID,
		SenderType:          rm.SenderType,
		SenderAgentID:       rm.SenderAgentID,
		SenderSlug:          rm.SenderSlug,
		MessageKind:         rm.MessageKind,
		ContentMD:           rm.ContentMD,
		Mentions:            rm.Mentions,
		TokenUsage:          rm.TokenUsage,
		RunID:               rm.RunID,
		SentAt:              rm.SentAt,
	}
}

func fromContractRoomResponse(resp contracts.AgentRoomTurnResponse, err error) (modagentrooms.AgentTurnResponse, error) {
	if err != nil {
		if errors.Is(err, contracts.ErrAgentRoomRunnerNotApplicable) {
			return modagentrooms.AgentTurnResponse{}, modagentrooms.ErrRunnerNotApplicable
		}
		return modagentrooms.AgentTurnResponse{}, err
	}
	return modagentrooms.AgentTurnResponse{
		ContentMD:        resp.ContentMD,
		PromptTokens:     resp.PromptTokens,
		CompletionTokens: resp.CompletionTokens,
		CostCents:        resp.CostCents,
		Mentions:         resp.Mentions,
		AssignedAgents:   resp.AssignedAgents,
	}, nil
}

// NewAgentRoomTurnExecutor adapts a neutral contracts.AgentRoomRunnerBridge into an
// agentrooms.TurnExecutor backed by agentrooms.NewRealTurnExecutor.
func NewAgentRoomTurnExecutor(bridge contracts.AgentRoomRunnerBridge) modagentrooms.TurnExecutor {
	if bridge == nil {
		return nil
	}
	return modagentrooms.NewRealTurnExecutor(modagentrooms.RealTurnExecutorConfig{
		RunWithRunner: func(ctx context.Context, req modagentrooms.AgentTurnRequest, prompt string) (modagentrooms.AgentTurnResponse, error) {
			resp, err := bridge.RunWithRunner(ctx, toContractRoomRequest(req), prompt)
			return fromContractRoomResponse(resp, err)
		},
		CompleteWithGateway: func(ctx context.Context, req modagentrooms.AgentTurnRequest, sysPrompt, userPrompt string) (modagentrooms.AgentTurnResponse, error) {
			resp, err := bridge.CompleteWithGateway(ctx, toContractRoomRequest(req), sysPrompt, userPrompt)
			return fromContractRoomResponse(resp, err)
		},
		Fallback: modagentrooms.TurnExecutorFunc(func(ctx context.Context, req modagentrooms.AgentTurnRequest) (modagentrooms.AgentTurnResponse, error) {
			resp, err := bridge.BuildGroundedFallback(ctx, toContractRoomRequest(req))
			return fromContractRoomResponse(resp, err)
		}),
		AllowFallback: true,
	})
}

// NewAgentRoomMessageObserver adapts a neutral contracts.AgentRoomMessagePublisher into
// an agentrooms.MessageObserver callback.
func NewAgentRoomMessageObserver(pub contracts.AgentRoomMessagePublisher) modagentrooms.MessageObserver {
	if pub == nil {
		return nil
	}
	return func(ctx context.Context, rm modagentrooms.RoomMessage) {
		pub(ctx, toContractRoomMessage(rm))
	}
}
