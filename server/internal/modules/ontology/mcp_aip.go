package ontology

import (
	"context"
	"encoding/json"
	"strings"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// registerAIPCompositeTools registers read-only L0 AIP composite tools (`ontology_graph_query`
// and `ontology_scenario_simulate`) once on the plugin Scope with automatic LIFO disposal.
func (s *Service) registerAIPCompositeTools(scope *extruntime.Scope) {
	if s == nil || scope == nil || scope.Disposed() {
		return
	}
	batch := []extruntime.ToolRegistration{
		{
			Spec: extsdk.ToolSpec{
				Name:        "ontology_graph_query",
				Title:       "Ontology Composite Graph Query",
				Description: "Execute root filter + 1..5 hop typed semi-join traversal + SQL aggregations in a single call with OSP/PSP security.",
				PluginSlug:  ModuleSlug,
				RiskLevel:   extsdk.RiskL0,
				ReadOnly:    true,
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"space_slug":       map[string]any{"type": "string", "description": "Target space slug"},
						"namespace":        map[string]any{"type": "string", "description": "Ontology namespace"},
						"root_object_type": map[string]any{"type": "string", "description": "Starting ObjectType ID"},
						"root_filters":     map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"root_sort":        map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"root_aggregates":  map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"root_limit":       map[string]any{"type": "integer"},
						"root_offset":      map[string]any{"type": "integer"},
						"link_path":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
						"target_filters":   map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"target_sort":      map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"target_aggregates": map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
						"target_limit":     map[string]any{"type": "integer"},
					},
					"required": []string{"namespace"},
				},
			},
			Handler: s.invokeGraphQueryTool,
		},
		{
			Spec: extsdk.ToolSpec{
				Name:        "ontology_scenario_simulate",
				Title:       "Ontology Scenario What-If Simulation",
				Description: "Chain N Kinetic Action dry-runs against an ephemeral zero-copy in-memory ScenarioOverlay (0 DB mutations, full OSP/PSP & L1 HITL prediction).",
				PluginSlug:  ModuleSlug,
				RiskLevel:   extsdk.RiskL0,
				ReadOnly:    true,
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"space_slug": map[string]any{"type": "string", "description": "Target space slug"},
						"namespace":  map[string]any{"type": "string", "description": "Ontology namespace"},
						"steps": map[string]any{
							"type":        "array",
							"description": "Ordered Kinetic Action steps to simulate in memory",
							"items": map[string]any{
								"type": "object",
								"properties": map[string]any{
									"action_type": map[string]any{"type": "string"},
									"parameters":  map[string]any{"type": "object"},
								},
								"required": []string{"action_type"},
							},
						},
						"read_back": map[string]any{
							"type": "array",
							"items": map[string]any{
								"type": "object",
								"properties": map[string]any{
									"object_type": map[string]any{"type": "string"},
									"object_id":   map[string]any{"type": "string"},
								},
								"required": []string{"object_type", "object_id"},
							},
						},
					},
					"required": []string{"namespace", "steps"},
				},
			},
			Handler: s.invokeScenarioSimulateTool,
		},
	}
	if _, err := scope.RegisterToolBatchE(batch); err != nil {
		for _, item := range batch {
			_, _ = scope.RegisterToolE(item.Spec, item.Handler)
		}
	}
}

func (s *Service) invokeGraphQueryTool(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		SpaceSlug string `json:"space_slug,omitempty"`
		GraphQueryInput
	}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &args); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	if strings.TrimSpace(args.SpaceSlug) == "" && strings.TrimSpace(req.SpaceSlug) == "" {
		return &extsdk.ToolResult{IsError: true, Content: "space_slug is required"}, nil
	}
	spaceID, spaceSlug, _, principal, err := s.resolveMCPTargetSpace(ctx, "", "", args.SpaceSlug, "read", req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if spaceID == "" {
		return &extsdk.ToolResult{IsError: true, Content: "space_slug could not be resolved"}, nil
	}
	res, err := s.QueryGraph(ctx, spaceID, spaceSlug, principal, args.GraphQueryInput)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content: string(raw),
		Data:    raw,
	}, nil
}

func (s *Service) invokeScenarioSimulateTool(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		SpaceSlug string `json:"space_slug,omitempty"`
		ScenarioSimulateInput
	}
	if len(req.Arguments) > 0 {
		if err := json.Unmarshal(req.Arguments, &args); err != nil {
			return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
		}
	}
	if strings.TrimSpace(args.SpaceSlug) == "" && strings.TrimSpace(req.SpaceSlug) == "" {
		return &extsdk.ToolResult{IsError: true, Content: "space_slug is required"}, nil
	}
	spaceID, spaceSlug, _, principal, err := s.resolveMCPTargetSpace(ctx, "", "", args.SpaceSlug, "read", req)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if spaceID == "" {
		return &extsdk.ToolResult{IsError: true, Content: "space_slug could not be resolved"}, nil
	}
	res, err := s.SimulateScenario(ctx, spaceID, spaceSlug, principal, args.ScenarioSimulateInput)
	if err != nil {
		return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	raw, _ := json.Marshal(res)
	return &extsdk.ToolResult{
		Content: string(raw),
		Data:    raw,
	}, nil
}
