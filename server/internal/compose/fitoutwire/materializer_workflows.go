package fitoutwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
)

type workflowAssetJSON struct {
	ID                    string                         `json:"id"`
	Slug                  string                         `json:"slug"`
	Name                  string                         `json:"name"`
	Description           string                         `json:"description"`
	RunAsServicePrincipal *bool                          `json:"run_as_service_principal,omitempty"`
	TriggerType           string                         `json:"trigger_type"`
	TriggerConfig         map[string]any                 `json:"trigger_config,omitempty"`
	Enabled               *bool                          `json:"enabled,omitempty"`
	Schedule              *workflows.UpsertScheduleInput `json:"schedule,omitempty"`
	Steps                 []workflows.WorkflowStep       `json:"steps,omitempty"`
	Nodes                 []workflowNodeAsset            `json:"nodes,omitempty"`
	SchemaVersion         int                            `json:"schema_version,omitempty"`
	Graph                 *workflows.WorkflowGraph       `json:"graph,omitempty"`
	PublishedAsTool       *bool                          `json:"published_as_tool,omitempty"`
	ToolSchema            json.RawMessage                `json:"tool_schema,omitempty"`
}

type workflowNodeAsset struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Label         string          `json:"label"`
	Type          string          `json:"type"`
	ApprovalKind  string          `json:"approval_kind"`
	RiskLevel     string          `json:"risk_level"`
	Title         string          `json:"title"`
	Summary       string          `json:"summary"`
	ContextFields []string        `json:"context_fields"`
	Config        json.RawMessage `json:"config"`
}

func (m *Materializer) materializeWorkflows(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
) error {
	if len(req.Spec.Assets.Workflows) == 0 {
		return nil
	}
	if m.deps.Workflows == nil {
		return errors.New("workflows module is not active; cannot materialize declared assets.workflows")
	}
	if strings.TrimSpace(targetSpace.ID) == "" && strings.TrimSpace(targetSpace.Slug) == "" {
		return errors.New("no target space available to materialize workflows")
	}

	existingList, err := m.deps.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{
		OrgID:     req.OrgID,
		SpaceID:   targetSpace.ID,
		SpaceSlug: targetSpace.Slug,
	})
	if err != nil {
		return fmt.Errorf("list existing workflows: %w", err)
	}
	existingByKey := make(map[string]workflows.Workflow, len(existingList))
	existingByName := make(map[string]workflows.Workflow, len(existingList))
	for _, wf := range existingList {
		existingByName[strings.ToLower(strings.TrimSpace(wf.Name))] = wf
		if k := extractFitoutWorkflowKey(wf.TriggerConfig); k != "" {
			existingByKey[k] = wf
		}
	}

	seen := make(map[string]bool, len(req.Spec.Assets.Workflows))
	for _, rawRef := range req.Spec.Assets.Workflows {
		refPath := cleanAssetRef(rawRef)
		if refPath == "" || seen[refPath] {
			continue
		}
		seen[refPath] = true

		rawBytes, ok := files[refPath]
		if !ok {
			return fmt.Errorf("declared workflow asset %q not found in archive", refPath)
		}
		var doc workflowAssetJSON
		if err := json.Unmarshal(rawBytes, &doc); err != nil {
			return fmt.Errorf("parse workflow asset %q: %w", refPath, err)
		}

		wfKeyStem := firstNonEmpty(doc.Slug, doc.ID, stemOf(refPath))
		wfMarker := req.Slug + "/" + wfKeyStem
		wfName := strings.TrimSpace(doc.Name)
		if wfName == "" {
			wfName = humanizeSlug(wfKeyStem)
		}
		wfDesc := strings.TrimSpace(doc.Description)
		trigType := strings.TrimSpace(doc.TriggerType)
		if trigType == "" {
			trigType = workflows.TriggerManual
		}
		if !workflows.IsValidTriggerType(trigType) {
			return fmt.Errorf("workflow asset %q unsupported trigger_type %q", refPath, trigType)
		}

		trigCfgMap := make(map[string]any, len(doc.TriggerConfig)+1)
		for k, v := range doc.TriggerConfig {
			trigCfgMap[k] = v
		}
		trigCfgMap["_fitout_workflow_key"] = wfMarker
		trigCfgRaw, err := json.Marshal(trigCfgMap)
		if err != nil {
			return fmt.Errorf("marshal trigger_config for %q: %w", refPath, err)
		}

		var (
			steps         []workflows.WorkflowStep
			schemaVersion = 1
			graphPtr      *workflows.WorkflowGraph
		)
		if doc.SchemaVersion == 2 || (doc.Graph != nil && len(doc.Graph.Nodes) > 0) {
			if doc.Graph == nil || len(doc.Graph.Nodes) == 0 {
				return fmt.Errorf("workflow asset %q declares schema_version=2 without graph.nodes", refPath)
			}
			normGraph := workflows.NormalizeWorkflowGraph(*doc.Graph)
			if vErr := workflows.ValidateWorkflowGraph(normGraph); vErr != nil {
				return fmt.Errorf("workflow asset %q failed v2 graph validation: %w", refPath, vErr)
			}
			schemaVersion = 2
			graphPtr = &normGraph
			steps = []workflows.WorkflowStep{}
		} else {
			steps, err = normalizeWorkflowSteps(refPath, doc.Steps, doc.Nodes)
			if err != nil {
				return err
			}
		}

		enabled := true
		if doc.Enabled != nil {
			enabled = *doc.Enabled
		}
		pubAsTool := doc.PublishedAsTool != nil && *doc.PublishedAsTool

		existing, found := existingByKey[wfMarker]
		if !found {
			existing, found = existingByName[strings.ToLower(wfName)]
		}

		if !found {
			created, cErr := m.deps.Workflows.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
				OrgID:                 req.OrgID,
				SpaceID:               targetSpace.ID,
				SpaceSlug:             targetSpace.Slug,
				Name:                  wfName,
				Description:           wfDesc,
				RunAsServicePrincipal: doc.RunAsServicePrincipal,
				TriggerType:           trigType,
				TriggerConfig:         trigCfgRaw,
				Steps:                 steps,
				SchemaVersion:         schemaVersion,
				Graph:                 graphPtr,
				PublishedAsTool:       doc.PublishedAsTool,
				ToolSchema:            doc.ToolSchema,
				Enabled:               &enabled,
				Schedule:              doc.Schedule,
			})
			if cErr != nil {
				return fmt.Errorf("create workflow %q (%s): %w", wfName, refPath, cErr)
			}
			summary.Created++
			summary.IDs = append(summary.IDs, created.ID)
			existingByKey[wfMarker] = created
			existingByName[strings.ToLower(created.Name)] = created
			continue
		}

		if workflowChanged(existing, wfName, wfDesc, trigType, trigCfgRaw, steps, schemaVersion, graphPtr, pubAsTool, doc.ToolSchema, enabled) {
			n, d, tt, sv := wfName, wfDesc, trigType, schemaVersion
			st := steps
			en := enabled
			updated, uErr := m.deps.Workflows.UpdateWorkflow(ctx, existing.ID, workflows.UpdateWorkflowInput{
				Name:                  &n,
				Description:           &d,
				RunAsServicePrincipal: doc.RunAsServicePrincipal,
				TriggerType:           &tt,
				TriggerConfig:         trigCfgRaw,
				Steps:                 &st,
				SchemaVersion:         &sv,
				Graph:                 graphPtr,
				PublishedAsTool:       doc.PublishedAsTool,
				ToolSchema:            doc.ToolSchema,
				Enabled:               &en,
				Schedule:              doc.Schedule,
			})
			if uErr != nil {
				return fmt.Errorf("update workflow %q (%s): %w", wfName, refPath, uErr)
			}
			summary.Updated++
			summary.IDs = append(summary.IDs, updated.ID)
			existingByKey[wfMarker] = updated
			existingByName[strings.ToLower(updated.Name)] = updated
		} else {
			summary.Reused++
			summary.IDs = append(summary.IDs, existing.ID)
		}
	}
	return nil
}

func normalizeWorkflowSteps(assetPath string, steps []workflows.WorkflowStep, nodes []workflowNodeAsset) ([]workflows.WorkflowStep, error) {
	if len(steps) > 0 {
		out := make([]workflows.WorkflowStep, 0, len(steps))
		for i, st := range steps {
			t := strings.TrimSpace(st.Type)
			if !workflows.IsValidStepType(t) {
				return nil, fmt.Errorf("workflow asset %q step[%d] unsupported type %q", assetPath, i, st.Type)
			}
			st.Type = t
			if len(bytes.TrimSpace(st.Config)) == 0 {
				st.Config = json.RawMessage(`{}`)
			}
			out = append(out, st)
		}
		return out, nil
	}
	if len(nodes) == 0 {
		return []workflows.WorkflowStep{}, nil
	}

	out := make([]workflows.WorkflowStep, 0, len(nodes))
	for i, n := range nodes {
		rawType := strings.ToLower(strings.TrimSpace(n.Type))
		stepType := rawType
		switch rawType {
		case "check", "validate":
			stepType = workflows.StepTypeCondition
		case "approval", "hitl", "approval_gate":
			stepType = workflows.StepTypeApprovalGate
		case "notification":
			stepType = workflows.StepTypeNotify
		}
		if !workflows.IsValidStepType(stepType) {
			return nil, fmt.Errorf("workflow asset %q node[%d] unsupported type %q", assetPath, i, n.Type)
		}

		cfgMap := map[string]any{}
		if len(bytes.TrimSpace(n.Config)) > 0 {
			_ = json.Unmarshal(n.Config, &cfgMap)
		}
		if n.ApprovalKind != "" {
			cfgMap["approval_kind"] = strings.TrimSpace(n.ApprovalKind)
		}
		if n.RiskLevel != "" {
			cfgMap["risk_level"] = strings.TrimSpace(n.RiskLevel)
		}
		if title := firstNonEmpty(n.Title, n.Label, n.Name); title != "" {
			if _, ok := cfgMap["title"]; !ok {
				cfgMap["title"] = title
			}
		}
		if n.Summary != "" {
			cfgMap["summary"] = strings.TrimSpace(n.Summary)
		}
		if len(n.ContextFields) > 0 {
			cfgMap["context_fields"] = n.ContextFields
		}
		cfgRaw, err := json.Marshal(cfgMap)
		if err != nil {
			return nil, fmt.Errorf("marshal node[%d] config in %q: %w", i, assetPath, err)
		}
		out = append(out, workflows.WorkflowStep{
			ID:     firstNonEmpty(n.ID, fmt.Sprintf("step_%d", i+1)),
			Name:   firstNonEmpty(n.Name, n.Label, n.ID),
			Type:   stepType,
			Config: cfgRaw,
		})
	}
	return out, nil
}

func extractFitoutWorkflowKey(raw json.RawMessage) string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	k, _ := m["_fitout_workflow_key"].(string)
	return strings.TrimSpace(k)
}

func workflowChanged(
	cur workflows.Workflow,
	name, desc, trigType string,
	trigCfg json.RawMessage,
	steps []workflows.WorkflowStep,
	schemaVersion int,
	graph *workflows.WorkflowGraph,
	publishedAsTool bool,
	toolSchema json.RawMessage,
	enabled bool,
) bool {
	curSV := cur.SchemaVersion
	if curSV <= 0 {
		curSV = 1
	}
	if cur.Name != name || cur.Description != desc || cur.TriggerType != trigType ||
		cur.Enabled != enabled || curSV != schemaVersion || cur.PublishedAsTool != publishedAsTool {
		return true
	}
	if !jsonRawEqual(cur.TriggerConfig, trigCfg) {
		return true
	}
	curStepsRaw, _ := json.Marshal(cur.Steps)
	wantStepsRaw, _ := json.Marshal(steps)
	if !jsonRawEqual(curStepsRaw, wantStepsRaw) {
		return true
	}
	if schemaVersion == 2 || graph != nil || cur.Graph != nil {
		curGraphRaw, _ := json.Marshal(cur.Graph)
		wantGraphRaw, _ := json.Marshal(graph)
		if !jsonRawEqual(curGraphRaw, wantGraphRaw) {
			return true
		}
	}
	if len(bytes.TrimSpace(toolSchema)) > 0 && !jsonRawEqual(cur.ToolSchema, toolSchema) {
		return true
	}
	return false
}

func (m *Materializer) resolvePendingEcosystemPackages(
	req fitout.MaterializeRequest,
	files map[string][]byte,
) ([]fitout.EcosystemPackageRequirement, error) {
	reqs := req.Spec.RequiredEcosystemPackages
	if len(reqs) == 0 {
		if rawSpec, ok := files[fitout.SpecFileName]; ok && len(rawSpec) > 0 {
			var extra struct {
				RequiredEcosystemPackages []fitout.EcosystemPackageRequirement `json:"required_ecosystem_packages"`
			}
			if err := json.Unmarshal(rawSpec, &extra); err == nil {
				reqs = extra.RequiredEcosystemPackages
			}
		}
	}
	if len(reqs) == 0 {
		return nil, nil
	}

	activeCaps := ResolveActiveCapabilities(m.deps.Container, m.deps.ExtRegistry)
	seen := make(map[string]bool, len(reqs))
	pending := make([]fitout.EcosystemPackageRequirement, 0, len(reqs))

	for _, item := range reqs {
		pkg := strings.TrimSpace(item.Package)
		if pkg == "" {
			continue
		}
		lowPkg := strings.ToLower(pkg)
		// License compliance hard-guard: never accept official SUL-licensed n8n packages (with or without @version).
		if isDisallowedSULPackage(lowPkg) {
			return nil, fmt.Errorf("fitoutwire: disallowed SUL-licensed n8n package %q in required_ecosystem_packages", pkg)
		}

		eco := strings.ToLower(strings.TrimSpace(item.Ecosystem))
		if eco == "" {
			switch {
			case strings.HasSuffix(lowPkg, ".difypkg") || strings.HasPrefix(lowPkg, "dify:"):
				eco = "dify"
			case strings.HasPrefix(lowPkg, "@activepieces/piece-"):
				eco = "activepieces"
			case strings.HasPrefix(lowPkg, "n8n-nodes-") || strings.Contains(lowPkg, "/n8n-nodes-"):
				eco = "n8n_community"
			default:
				eco = "unknown"
			}
		}
		dedupeKey := eco + ":" + lowPkg
		if seen[dedupeKey] {
			continue
		}
		seen[dedupeKey] = true

		status := "pending_install"
		reason := ""
		switch eco {
		case "dify":
			if !activeCaps["ext-dify-runtime"] && !activeCaps["dify-runtime"] {
				status = "runtime_missing"
				reason = "Enable --profile ext-dify (ext-dify-runtime) to install this .difypkg package."
			}
		case "activepieces", "n8n_community":
			if !activeCaps["ext-js-connectors"] && !activeCaps["js-connectors"] {
				status = "runtime_missing"
				reason = "Enable --profile ext-js (ext-js-connectors) to install this MIT JS connector package."
			}
		}

		item.Ecosystem = eco
		item.Package = pkg
		item.Status = status
		item.Reason = reason
		pending = append(pending, item)
	}
	return pending, nil
}

func isDisallowedSULPackage(lowPkg string) bool {
	base := strings.TrimPrefix(lowPkg, "npm:")
	if strings.HasPrefix(base, "@n8n/") {
		return true
	}
	if !strings.HasPrefix(base, "@") {
		if idx := strings.IndexByte(base, '@'); idx > 0 {
			base = base[:idx]
		}
	}
	switch base {
	case "n8n", "n8n-cli", "n8n-core", "n8n-workflow", "n8n-nodes-base":
		return true
	}
	return false
}
