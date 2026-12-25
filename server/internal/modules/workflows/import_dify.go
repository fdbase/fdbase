package workflows

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"

	"go.yaml.in/yaml/v3"
)

// MaxDifyYAMLBytes caps accepted Dify DSL YAML payloads at 2 MiB.
const MaxDifyYAMLBytes = 2 * 1024 * 1024

var difyTemplateVarRe = regexp.MustCompile(`\{\{#([a-zA-Z0-9_\-\.]+)#\}\}`)

// DifyMissingCredential describes a stripped or unresolved credential slot detected during import.
type DifyMissingCredential struct {
	NodeID       string `json:"node_id,omitempty"`
	NodeName     string `json:"node_name,omitempty"`
	Provider     string `json:"provider"`
	CredentialID string `json:"credential_id,omitempty"`
	Kind         string `json:"kind"` // dify_plugin | http_bearer | env_secret | trigger_plugin
	Reason       string `json:"reason"`
}

// DifyMissingKnowledgeBase describes a Dify knowledge retrieval node whose tenant-encrypted dataset IDs
// must be rebound to an FDBase Space / Knowledge Base after import.
type DifyMissingKnowledgeBase struct {
	NodeID     string   `json:"node_id"`
	NodeName   string   `json:"node_name"`
	DatasetIDs []string `json:"dataset_ids,omitempty"`
	Reason     string   `json:"reason"`
}

// DifyUnsupportedNode records a Dify node type degraded to a disabled placeholder node.
type DifyUnsupportedNode struct {
	NodeID   string `json:"node_id"`
	NodeName string `json:"node_name"`
	DifyType string `json:"dify_type"`
	Reason   string `json:"reason"`
}

// DifyImportResult holds the converted Workflow v2 DAG along with structured migration diagnostics.
type DifyImportResult struct {
	DSLVersion            string                     `json:"dsl_version"`
	AppMode               string                     `json:"app_mode,omitempty"`
	WorkflowName          string                     `json:"workflow_name"`
	Description           string                     `json:"description"`
	TriggerType           string                     `json:"trigger_type"`
	TriggerConfig         json.RawMessage            `json:"trigger_config"`
	Graph                 WorkflowGraph              `json:"graph"`
	MappedNodes           int                        `json:"mapped_nodes"`
	TotalNodes            int                        `json:"total_nodes"`
	CoveragePercent       float64                    `json:"coverage_percent"`
	MissingCredentials    []DifyMissingCredential    `json:"missing_credentials"`
	MissingKnowledgeBases []DifyMissingKnowledgeBase `json:"missing_knowledge_bases"`
	UnsupportedNodes      []DifyUnsupportedNode      `json:"unsupported_nodes"`
	Warnings              []string                   `json:"warnings"`
}

type difyDSLDocument struct {
	Version      string            `yaml:"version"`
	Kind         string            `yaml:"kind"`
	App          difyAppMeta       `yaml:"app"`
	Dependencies []difyDependency  `yaml:"dependencies"`
	Workflow     *difyWorkflowSpec `yaml:"workflow"`
	Graph        *difyGraphSpec    `yaml:"graph"`
}

type difyAppMeta struct {
	Name        string `yaml:"name"`
	Mode        string `yaml:"mode"`
	Description string `yaml:"description"`
}

type difyDependency struct {
	Type              string         `yaml:"type"`
	CurrentIdentifier string         `yaml:"current_identifier"`
	Value             map[string]any `yaml:"value"`
}

type difyWorkflowSpec struct {
	ConversationVariables []difyEnvVar  `yaml:"conversation_variables"`
	EnvironmentVariables  []difyEnvVar  `yaml:"environment_variables"`
	Graph                 difyGraphSpec `yaml:"graph"`
}

type difyEnvVar struct {
	ID        string `yaml:"id"`
	Name      string `yaml:"name"`
	ValueType string `yaml:"value_type"`
	Value     any    `yaml:"value"`
}

type difyGraphSpec struct {
	Nodes    []difyNode    `yaml:"nodes"`
	Edges    []difyEdge    `yaml:"edges"`
	Viewport *difyViewport `yaml:"viewport"`
}

type difyViewport struct {
	X    float64 `yaml:"x"`
	Y    float64 `yaml:"y"`
	Zoom float64 `yaml:"zoom"`
}

type difyPosition struct {
	X float64 `yaml:"x"`
	Y float64 `yaml:"y"`
}

type difyNode struct {
	ID       string         `yaml:"id"`
	Type     string         `yaml:"type"`
	ParentID string         `yaml:"parentId"`
	Position difyPosition   `yaml:"position"`
	Data     map[string]any `yaml:"data"`
}

type difyEdge struct {
	ID           string         `yaml:"id"`
	Source       string         `yaml:"source"`
	Target       string         `yaml:"target"`
	SourceHandle string         `yaml:"sourceHandle"`
	TargetHandle string         `yaml:"targetHandle"`
	Data         map[string]any `yaml:"data"`
}

// ConvertDifyTemplate converts Dify template references like `{{#node_id.var#}}`
// into FDBase Workflow v2 template syntax `{{nodes.node_id.var}}`.
func ConvertDifyTemplate(s string) string {
	if !strings.Contains(s, "{{#") {
		return s
	}
	return difyTemplateVarRe.ReplaceAllStringFunc(s, func(match string) string {
		inner := strings.TrimSuffix(strings.TrimPrefix(match, "{{#"), "#}}")
		parts := strings.Split(inner, ".")
		if len(parts) < 2 {
			return "{{nodes." + inner + "}}"
		}
		ns := parts[0]
		rest := strings.Join(parts[1:], ".")
		switch ns {
		case "sys":
			return "{{trigger." + rest + "}}"
		case "env", "conversation":
			return "{{vars." + rest + "}}"
		default:
			return "{{nodes." + inner + "}}"
		}
	})
}

func convertDifySelectorToTemplate(sel []string) string {
	cleaned := make([]string, 0, len(sel))
	for _, p := range sel {
		if s := strings.TrimSpace(p); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 {
		return ""
	}
	return ConvertDifyTemplate("{{#" + strings.Join(cleaned, ".") + "#}}")
}

func convertDifySelectorToExpr(sel []string) string {
	cleaned := make([]string, 0, len(sel))
	for _, p := range sel {
		if s := strings.TrimSpace(p); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 {
		return "nil"
	}
	ns := cleaned[0]
	rest := cleaned[1:]
	var base string
	switch ns {
	case "sys":
		base = "trigger"
	case "env", "conversation":
		base = "vars"
	default:
		base = "nodes"
		rest = cleaned
	}
	var b strings.Builder
	b.WriteString(base)
	for _, seg := range rest {
		if isSimpleIdent(seg) {
			b.WriteByte('.')
			b.WriteString(seg)
		} else {
			quoted, _ := json.Marshal(seg)
			b.WriteByte('[')
			b.Write(quoted)
			b.WriteByte(']')
		}
	}
	return b.String()
}

func isSimpleIdent(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		if i == 0 {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_') {
				return false
			}
		} else {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_') {
				return false
			}
		}
	}
	return true
}

const maxDifyConvertDepth = 32

func convertDifyValueRecursive(v any) any {
	return convertDifyValueRecursiveDepth(v, 0)
}

func convertDifyValueRecursiveDepth(v any, depth int) any {
	if depth >= maxDifyConvertDepth {
		return v
	}
	switch tv := v.(type) {
	case string:
		return ConvertDifyTemplate(tv)
	case []any:
		out := make([]any, len(tv))
		for i, item := range tv {
			out[i] = convertDifyValueRecursiveDepth(item, depth+1)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(tv))
		for k, val := range tv {
			out[k] = convertDifyValueRecursiveDepth(val, depth+1)
		}
		return out
	default:
		return v
	}
}

// ImportDifyYAML parses a Dify Workflow or Chatflow DSL YAML document (v0.1.x–v0.7.0)
// and translates it into an FDBase Workflow v2 DAG with structured diagnostics.
func ImportDifyYAML(raw []byte) (DifyImportResult, error) {
	res := DifyImportResult{
		TriggerType:           TriggerManual,
		TriggerConfig:         json.RawMessage(`{}`),
		MissingCredentials:    []DifyMissingCredential{},
		MissingKnowledgeBases: []DifyMissingKnowledgeBase{},
		UnsupportedNodes:      []DifyUnsupportedNode{},
		Warnings:              []string{},
	}

	if len(raw) == 0 {
		return res, fmt.Errorf("%w: dify yaml payload is empty", ErrInvalidInput)
	}
	if len(raw) > MaxDifyYAMLBytes {
		return res, fmt.Errorf("%w: dify yaml exceeds maximum size of %d bytes", ErrInvalidInput, MaxDifyYAMLBytes)
	}

	var doc difyDSLDocument
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return res, fmt.Errorf("%w: invalid dify yaml: %v", ErrInvalidInput, err)
	}

	dslVersion := strings.TrimSpace(doc.Version)
	if dslVersion == "" {
		dslVersion = "0.1.0"
		res.Warnings = append(res.Warnings, "DSL version missing; parsed using 0.1.0 compatibility defaults.")
	}
	res.DSLVersion = dslVersion
	res.AppMode = strings.TrimSpace(doc.App.Mode)

	res.WorkflowName = strings.TrimSpace(doc.App.Name)
	if res.WorkflowName == "" {
		res.WorkflowName = "Imported Dify Workflow"
	}
	res.Description = strings.TrimSpace(doc.App.Description)

	if strings.EqualFold(res.AppMode, "advanced-chat") {
		res.Warnings = append(res.Warnings, "Imported Dify Chatflow (advanced-chat); multi-turn chat streaming semantics are adapted to Workflow v2 DAG nodes.")
	}

	var graphSpec *difyGraphSpec
	if doc.Workflow != nil {
		graphSpec = &doc.Workflow.Graph
	} else if doc.Graph != nil {
		graphSpec = doc.Graph
	}
	if graphSpec == nil || len(graphSpec.Nodes) == 0 {
		return res, fmt.Errorf("%w: dify yaml contains no workflow.graph.nodes", ErrInvalidInput)
	}

	// Scan environment secret variables & conversation variables.
	if doc.Workflow != nil {
		for _, ev := range doc.Workflow.EnvironmentVariables {
			if strings.EqualFold(strings.TrimSpace(ev.ValueType), "secret") {
				name := strings.TrimSpace(ev.Name)
				if name == "" {
					name = strings.TrimSpace(ev.ID)
				}
				res.MissingCredentials = append(res.MissingCredentials, DifyMissingCredential{
					Provider: name,
					Kind:     "env_secret",
					Reason:   "Dify secret environment variable is stripped on export; bind an FDBase Vault credential or workflow variable.",
				})
			}
		}
		if len(doc.Workflow.ConversationVariables) > 0 {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Chatflow declares %d conversation_variables; mapped to workflow vars namespace.", len(doc.Workflow.ConversationVariables)))
		}
	}

	// Precompute outgoing edge presence and synthetic container-start nodes.
	hasOutgoing := make(map[string]bool, len(graphSpec.Edges))
	for _, e := range graphSpec.Edges {
		if src := strings.TrimSpace(e.Source); src != "" {
			hasOutgoing[src] = true
		}
	}

	// Track synthetic container start nodes (`iteration-start`, `loop-start`) so their outgoing edges
	// can be rewired cleanly to `container(loop_body) -> child`.
	syntheticStartParent := make(map[string]string)
	containerIDs := make(map[string]bool)
	for _, dn := range graphSpec.Nodes {
		id := strings.TrimSpace(dn.ID)
		dtype := difyNodeType(dn)
		if dtype == "iteration" || dtype == "loop" {
			containerIDs[id] = true
		}
		if dtype == "iteration-start" || dtype == "loop-start" {
			parentID := strings.TrimSpace(dn.ParentID)
			if parentID == "" {
				parentID = strVal(dn.Data, "parentId")
			}
			if parentID != "" {
				syntheticStartParent[id] = parentID
			}
		}
	}

	nodes := make([]WorkflowNode, 0, len(graphSpec.Nodes))
	nodeByID := make(map[string]WorkflowNode, len(graphSpec.Nodes))
	ifElseTrueHandle := make(map[string]string) // node_id -> primary case_id for binary if_else
	multiCaseIfElse := make(map[string]bool)    // node_id -> converted to switch

	for i, dn := range graphSpec.Nodes {
		id := strings.TrimSpace(dn.ID)
		if id == "" {
			id = fmt.Sprintf("node_%d", i+1)
		}
		dtype := difyNodeType(dn)
		if dtype == "iteration-start" || dtype == "loop-start" {
			// Synthetic Dify container anchor; rewired via container loop_body edges.
			continue
		}
		if dtype == "custom-note" || dtype == "note" {
			// Canvas sticky notes are non-executable visual annotations.
			continue
		}

		res.TotalNodes++
		if len(nodes) >= MaxDAGNodes {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Graph exceeds FDBase max node limit (%d); remaining nodes were truncated.", MaxDAGNodes))
			break
		}

		title := strings.TrimSpace(strVal(dn.Data, "title"))
		if title == "" {
			title = dtype
		}
		parentID := strings.TrimSpace(dn.ParentID)
		if parentID == "" {
			parentID = strVal(dn.Data, "parentId")
		}
		if parentID != "" && !containerIDs[parentID] {
			parentID = ""
		}

		wfNode := WorkflowNode{
			ID:       id,
			Name:     title,
			ParentID: parentID,
			Position: NodePosition{X: dn.Position.X, Y: dn.Position.Y},
			Retry:    parseDifyRetry(dn.Data),
		}
		wfNode.ErrorPolicy = parseDifyErrorPolicy(dn.Data)

		mapped := true
		cfgMap := map[string]any{}

		switch dtype {
		case "start":
			wfNode.Type = NodeTypeTrigger
			cfgMap["trigger_type"] = TriggerManual
			if vars, ok := dn.Data["variables"]; ok {
				cfgMap["input_variables"] = convertDifyValueRecursive(vars)
			}

		case "trigger-webhook":
			wfNode.Type = NodeTypeTrigger
			res.TriggerType = TriggerWebhook
			tcfg := map[string]any{
				"source":       "dify_webhook",
				"method":       firstStr(strVal(dn.Data, "method"), "POST"),
				"content_type": firstStr(strVal(dn.Data, "content_type"), "application/json"),
			}
			if params, ok := dn.Data["params"]; ok {
				tcfg["params"] = convertDifyValueRecursive(params)
			}
			if headers, ok := dn.Data["headers"]; ok {
				tcfg["headers"] = convertDifyValueRecursive(headers)
			}
			if body, ok := dn.Data["body"]; ok {
				tcfg["body"] = convertDifyValueRecursive(body)
			}
			res.TriggerConfig = mustJSON(tcfg)
			cfgMap["trigger_type"] = TriggerWebhook
			cfgMap["webhook"] = tcfg
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (trigger-webhook): Dify clears webhook URLs on export; FDBase will generate a new signed webhook endpoint upon save.", title))

		case "trigger-schedule":
			wfNode.Type = NodeTypeTrigger
			res.TriggerType = TriggerSchedule
			cronExpr := firstStr(strVal(dn.Data, "cron_expression"), strVal(dn.Data, "cron"))
			tz := firstStr(strVal(dn.Data, "timezone"), "UTC")
			tcfg := map[string]any{
				"source":          "dify_schedule",
				"cron_expression": cronExpr,
				"timezone":        tz,
			}
			res.TriggerConfig = mustJSON(tcfg)
			cfgMap["trigger_type"] = TriggerSchedule
			cfgMap["cron_expression"] = cronExpr
			cfgMap["timezone"] = tz
			if cronExpr == "" {
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (trigger-schedule): Dify resets schedule cron on export; configure the schedule in FDBase.", title))
			}

		case "trigger-plugin":
			wfNode.Type = NodeTypeTrigger
			res.TriggerType = TriggerEvent
			providerID := firstStr(strVal(dn.Data, "provider_id"), strVal(dn.Data, "provider_name"), "plugin")
			eventName := firstStr(strVal(dn.Data, "event_name"), "event")
			eventType := fmt.Sprintf("ext.ext-dify-runtime.%s.%s", sanitizeSlugSegment(providerID), sanitizeSlugSegment(eventName))
			tcfg := map[string]any{
				"event_type":  eventType,
				"provider_id": providerID,
				"event_name":  eventName,
			}
			res.TriggerConfig = mustJSON(tcfg)
			cfgMap["trigger_type"] = TriggerEvent
			cfgMap["event_type"] = eventType
			res.MissingCredentials = append(res.MissingCredentials, DifyMissingCredential{
				NodeID:   id,
				NodeName: title,
				Provider: providerID,
				Kind:     "trigger_plugin",
				Reason:   "Dify trigger-plugin subscription_id is stripped on export; enable ext-dify-runtime and rebind trigger credentials.",
			})

		case "llm":
			wfNode.Type = NodeTypeLLMChat
			cfgMap = buildDifyLLMChatConfig(dn.Data)

		case "knowledge-retrieval", "knowledge-retrieval-v2":
			wfNode.Type = StepTypeKBSearch
			qSel := extractStringSlice(dn.Data["query_variable_selector"])
			queryStr := convertDifySelectorToTemplate(qSel)
			if queryStr == "" {
				queryStr = ConvertDifyTemplate(strVal(dn.Data, "query"))
			}
			cfgMap["query"] = queryStr
			topK := 5
			if mrc, ok := asMap(dn.Data["multiple_retrieval_config"]); ok {
				if k := intVal(mrc["top_k"]); k > 0 {
					topK = k
				}
				if st, ok := floatVal(mrc["score_threshold"]); ok && st > 0 {
					cfgMap["score_threshold"] = st
				}
			} else if src, ok := asMap(dn.Data["single_retrieval_config"]); ok {
				if k := intVal(src["top_k"]); k > 0 {
					topK = k
				}
			}
			cfgMap["top_k"] = topK
			dsIDs := extractStringSlice(dn.Data["dataset_ids"])
			if cs := strVal(dn.Data, "control_space_id"); cs != "" {
				dsIDs = append(dsIDs, cs)
			}
			res.MissingKnowledgeBases = append(res.MissingKnowledgeBases, DifyMissingKnowledgeBase{
				NodeID:     id,
				NodeName:   title,
				DatasetIDs: dsIDs,
				Reason:     "Dify dataset_ids are tenant-encrypted on export and cannot be decrypted cross-platform; select an FDBase Space or external knowledge source.",
			})

		case "question-classifier":
			wfNode.Type = NodeTypeLLMClassify
			cfgMap = buildDifyClassifierConfig(dn.Data)

		case "if-else":
			cases := extractDifyIfElseCases(dn.Data)
			if len(cases) <= 1 {
				wfNode.Type = NodeTypeIfElse
				if len(cases) == 1 {
					cfgMap["expr"] = cases[0].expr
					ifElseTrueHandle[id] = cases[0].id
				} else {
					cfgMap["expr"] = "true"
					ifElseTrueHandle[id] = "true"
				}
			} else {
				wfNode.Type = NodeTypeSwitch
				multiCaseIfElse[id] = true
				switchCases := make([]map[string]any, 0, len(cases))
				for _, c := range cases {
					switchCases = append(switchCases, map[string]any{
						"id":   c.id,
						"expr": c.expr,
					})
				}
				cfgMap["cases"] = switchCases
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (if-else with %d branches): mapped to FDBase switch node to preserve ELIF routes.", title, len(cases)))
			}

		case "http-request":
			wfNode.Type = NodeTypeHTTPRequest
			var redactedHdrs []string
			cfgMap, redactedHdrs = buildDifyHTTPConfig(dn.Data)
			for _, hk := range redactedHdrs {
				kind := CredentialKindAPIKey
				if strings.EqualFold(hk, "authorization") || strings.EqualFold(hk, "proxy-authorization") {
					kind = CredentialKindHTTPBearer
				}
				res.MissingCredentials = append(res.MissingCredentials, DifyMissingCredential{
					NodeID:   id,
					NodeName: title,
					Provider: fmt.Sprintf("http:header:%s", strings.ToLower(hk)),
					Kind:     kind,
					Reason:   "Hardcoded sensitive HTTP header stripped on import; bind an encrypted Workflow Credential.",
				})
			}
			if authMap, ok := asMap(dn.Data["authorization"]); ok {
				authType := strings.ToLower(strings.TrimSpace(strVal(authMap, "type")))
				if authType != "" && authType != "no-auth" && authType != "none" {
					res.MissingCredentials = append(res.MissingCredentials, DifyMissingCredential{
						NodeID:   id,
						NodeName: title,
						Provider: fmt.Sprintf("http:%s", authType),
						Kind:     CredentialKindHTTPBearer,
						Reason:   "HTTP authorization credentials must be bound via FDBase Vault workflow credentials.",
					})
				}
			}

		case "code":
			wfNode.Type = NodeTypeCode
			rawLang := strings.ToLower(strings.TrimSpace(strVal(dn.Data, "code_language")))
			lang := "javascript"
			if strings.HasPrefix(rawLang, "python") {
				lang = "python"
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (code): Python3 code node requires Tier 3 UID 10002 Python sandbox or translation to QuickJS JavaScript.", title))
			}
			cfgMap["language"] = lang
			cfgMap["code"] = strVal(dn.Data, "code")
			if vars, ok := dn.Data["variables"]; ok {
				cfgMap["variables"] = convertDifyValueRecursive(vars)
			}

		case "iteration":
			wfNode.Type = NodeTypeIteration
			iterSel := extractStringSlice(dn.Data["iterator_selector"])
			if len(iterSel) > 0 {
				cfgMap["items_expr"] = convertDifySelectorToExpr(iterSel)
			}
			conc := intVal(dn.Data["parallel_nums"])
			if conc <= 0 {
				if boolVal(dn.Data["is_parallel"]) {
					conc = 4
				} else {
					conc = 1
				}
			}
			if conc > MaxIterationConcurrencyCap {
				conc = MaxIterationConcurrencyCap
			}
			cfgMap["max_concurrency"] = conc
			cfgMap["error_mode"] = mapDifyIterationErrorMode(strVal(dn.Data, "error_handle_mode"))

		case "loop":
			wfNode.Type = NodeTypeLoop
			maxIter := intVal(dn.Data["loop_count"])
			if maxIter <= 0 {
				maxIter = 10
			}
			if maxIter > MaxLoopIterationsHardCap {
				maxIter = MaxLoopIterationsHardCap
			}
			cfgMap["max_iterations"] = maxIter
			if breakExpr := compileDifyConditionGroup(dn.Data["break_conditions"], firstStr(strVal(dn.Data, "logical_operator"), "and")); breakExpr != "" {
				cfgMap["break_expr"] = breakExpr
			}
			if initVars := extractDifyLoopVars(dn.Data["loop_variables"]); len(initVars) > 0 {
				cfgMap["init_vars"] = initVars
			}

		case "parameter-extractor":
			wfNode.Type = NodeTypeLLMExtract
			cfgMap = buildDifyExtractorConfig(dn.Data)

		case "variable-aggregator", "variable-assigner":
			wfNode.Type = NodeTypeMerge
			cfgMap["mode"] = "object"
			if vars, ok := dn.Data["variables"]; ok {
				cfgMap["variables"] = convertDifyValueRecursive(vars)
			}

		case "assigner":
			wfNode.Type = NodeTypeSet
			cfgMap = buildDifyAssignerConfig(dn.Data)

		case "template-transform":
			wfNode.Type = NodeTypeTransform
			tmpl := ConvertDifyTemplate(strVal(dn.Data, "template"))
			cfgMap["template"] = tmpl
			if vars, ok := dn.Data["variables"]; ok {
				cfgMap["variables"] = convertDifyValueRecursive(vars)
			}
			if strings.Contains(tmpl, "{%") || strings.Contains(tmpl, "|") {
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (template-transform): Jinja2 filters/blocks detected; review expression compatibility.", title))
			}

		case "tool":
			wfNode.Type = NodeTypeTool
			providerID := firstStr(strVal(dn.Data, "provider_id"), strVal(dn.Data, "provider_name"), "dify")
			toolName := firstStr(strVal(dn.Data, "tool_name"), "invoke")
			cfgMap["tool_name"] = fmt.Sprintf("dify__%s__%s", sanitizeSlugSegment(providerID), sanitizeSlugSegment(toolName))
			cfgMap["provider_id"] = providerID
			cfgMap["provider_type"] = strVal(dn.Data, "provider_type")
			cfgMap["arguments"] = extractDifyToolParams(dn.Data["tool_parameters"])
			res.MissingCredentials = append(res.MissingCredentials, DifyMissingCredential{
				NodeID:       id,
				NodeName:     title,
				Provider:     providerID,
				CredentialID: strVal(dn.Data, "credential_id"),
				Kind:         CredentialKindDifyPlugin,
				Reason:       "Dify strips tool credential_id on export; install the plugin in ext-dify-runtime and bind a Vault credential if required.",
			})

		case "human-input":
			wfNode.Type = StepTypeApprovalGate
			cfgMap["title"] = title
			cfgMap["summary"] = ConvertDifyTemplate(firstStr(strVal(dn.Data, "form_content"), strVal(dn.Data, "desc"), title))
			if actions, ok := dn.Data["user_actions"]; ok {
				cfgMap["user_actions"] = convertDifyValueRecursive(actions)
			}

		case "end", "loop-end":
			wfNode.Type = NodeTypeEnd
			if outs, ok := dn.Data["outputs"]; ok {
				cfgMap["outputs"] = convertDifyOutputs(outs)
			}

		case "answer":
			ans := ConvertDifyTemplate(strVal(dn.Data, "answer"))
			if hasOutgoing[id] {
				// Mid-flow Chatflow answer node: preserve downstream edges via `set` node.
				wfNode.Type = NodeTypeSet
				cfgMap["values"] = map[string]any{"answer": ans}
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (answer): mid-flow Chatflow answer has outgoing edges; mapped to set node to preserve DAG topology.", title))
			} else {
				wfNode.Type = NodeTypeEnd
				cfgMap["answer"] = ans
				res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (answer): Chatflow answer node mapped to Workflow v2 end node.", title))
			}

		default:
			mapped = false
			wfNode.Type = NodeTypeSet
			wfNode.Disabled = true
			wfNode.Name = fmt.Sprintf("[Unsupported: %s] %s", dtype, title)
			cfgMap = map[string]any{
				"_dify_unsupported_type": dtype,
				"_dify_comment":          fmt.Sprintf("Unsupported Dify node type %q degraded to disabled placeholder.", dtype),
				"_dify_original_title":   title,
			}
			reason := fmt.Sprintf("Dify node type %q is not natively supported; degraded to disabled placeholder.", dtype)
			res.UnsupportedNodes = append(res.UnsupportedNodes, DifyUnsupportedNode{
				NodeID:   id,
				NodeName: title,
				DifyType: dtype,
				Reason:   reason,
			})
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): %s", title, dtype, reason))
		}

		if mapped {
			res.MappedNodes++
		}
		wfNode.Config = mustJSON(cfgMap)
		nodes = append(nodes, wfNode)
		nodeByID[id] = wfNode
	}

	if len(nodes) == 0 {
		return res, fmt.Errorf("%w: dify yaml has no importable workflow nodes", ErrInvalidInput)
	}

	// Translate edges with handle normalization, synthetic-start rewiring, and container boundary safety.
	edges := make([]WorkflowEdge, 0, len(graphSpec.Edges))
	seenEdge := make(map[string]bool, len(graphSpec.Edges))
	for i, de := range graphSpec.Edges {
		srcID := strings.TrimSpace(de.Source)
		dstID := strings.TrimSpace(de.Target)
		rawHandle := strings.TrimSpace(de.SourceHandle)

		// Rewire synthetic `iteration-start` / `loop-start` -> child into `container(loop_body) -> child`.
		if parentContainer, isSynth := syntheticStartParent[srcID]; isSynth {
			srcID = parentContainer
			rawHandle = "loop_body"
		}
		if _, dstIsSynth := syntheticStartParent[dstID]; dstIsSynth {
			continue
		}

		srcNode, srcOK := nodeByID[srcID]
		dstNode, dstOK := nodeByID[dstID]
		if !srcOK || !dstOK || srcID == dstID {
			continue
		}
		if srcNode.Type == NodeTypeEnd {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Dropped outgoing edge from end node %q to %q.", srcID, dstID))
			continue
		}

		srcHandle := mapDifySourceHandle(srcNode, dstNode, rawHandle, ifElseTrueHandle[srcID], multiCaseIfElse[srcID])
		dstHandle := strings.TrimSpace(de.TargetHandle)
		if dstHandle == "" || dstHandle == "target" {
			dstHandle = "default"
		}

		// Guard container boundary invariants before emitting edge.
		if err := validateEdgeContainerBoundary(srcNode, srcHandle, dstNode); err != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Skipped edge %s -> %s crossing container boundary.", srcID, dstID))
			continue
		}

		edgeKey := srcID + "|" + srcHandle + "->" + dstID + "|" + dstHandle
		if seenEdge[edgeKey] {
			continue
		}
		seenEdge[edgeKey] = true

		edgeID := strings.TrimSpace(de.ID)
		if edgeID == "" {
			edgeID = fmt.Sprintf("edge_%d", i+1)
		}
		edges = append(edges, WorkflowEdge{
			ID:           edgeID,
			Source:       srcID,
			SourceHandle: srcHandle,
			Target:       dstID,
			TargetHandle: dstHandle,
		})
	}

	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes:         nodes,
		Edges:         edges,
	}
	if graphSpec.Viewport != nil {
		graph.Viewport = &GraphViewport{
			X:    graphSpec.Viewport.X,
			Y:    graphSpec.Viewport.Y,
			Zoom: graphSpec.Viewport.Zoom,
		}
	}
	graph = NormalizeWorkflowGraph(graph)

	if err := ValidateWorkflowGraph(graph); err != nil {
		return res, fmt.Errorf("%w: imported dify graph failed validation: %v", ErrInvalidGraph, err)
	}

	res.Graph = graph
	if res.TotalNodes > 0 {
		pct := float64(res.MappedNodes) * 100.0 / float64(res.TotalNodes)
		res.CoveragePercent = math.Round(pct*10) / 10
	}
	return res, nil
}

func difyNodeType(dn difyNode) string {
	if dn.Data != nil {
		if t := strings.TrimSpace(strVal(dn.Data, "type")); t != "" {
			return strings.ToLower(t)
		}
	}
	return strings.ToLower(strings.TrimSpace(dn.Type))
}

func mapDifySourceHandle(src, dst WorkflowNode, rawHandle, ifElsePrimaryCase string, isMultiCase bool) string {
	h := strings.TrimSpace(rawHandle)
	if strings.EqualFold(h, "fail-branch") || strings.EqualFold(h, "error") {
		return "error"
	}
	if NodeClassOf(src.Type) == NodeClassContainer {
		if dst.ParentID == src.ID {
			return "loop_body"
		}
		if h == "" || h == "source" || h == "default" {
			return "done"
		}
		return "done"
	}
	switch src.Type {
	case NodeTypeIfElse, StepTypeCondition:
		lower := strings.ToLower(h)
		if lower == "false" || lower == "else" {
			return "false"
		}
		if lower == "true" || lower == "if" || (ifElsePrimaryCase != "" && h == ifElsePrimaryCase) {
			return "true"
		}
		if h == "" || lower == "source" {
			return "default"
		}
		return "true"
	case NodeTypeSwitch:
		lower := strings.ToLower(h)
		if h == "" || lower == "source" || lower == "default" || lower == "false" || lower == "else" {
			return "default"
		}
		if strings.HasPrefix(h, "case_") {
			return h
		}
		if isMultiCase {
			return "case_" + h
		}
		return "case_" + h
	case NodeTypeLLMClassify:
		lower := strings.ToLower(h)
		if h == "" || lower == "source" || lower == "default" {
			return "default"
		}
		if strings.HasPrefix(h, "case_") {
			return h
		}
		return "case_" + h
	case StepTypeApprovalGate:
		lower := strings.ToLower(h)
		if strings.Contains(lower, "reject") || strings.Contains(lower, "deny") || lower == "false" {
			return "rejected"
		}
		if strings.Contains(lower, "approv") || strings.Contains(lower, "confirm") || lower == "true" {
			return "approved"
		}
		return "default"
	default:
		return "default"
	}
}

func parseDifyRetry(data map[string]any) *RetryPolicy {
	rc, ok := asMap(data["retry_config"])
	if !ok {
		return nil
	}
	if enabled, has := rc["retry_enabled"]; has && !boolVal(enabled) {
		return nil
	}
	maxRetries := intVal(rc["max_retries"])
	interval := intVal(rc["retry_interval"])
	if maxRetries <= 0 && interval <= 0 {
		return nil
	}
	if maxRetries > 5 {
		maxRetries = 5
	}
	if interval < 0 {
		interval = 0
	}
	if interval > 60000 {
		interval = 60000
	}
	return &RetryPolicy{
		MaxRetries: maxRetries,
		BackoffMS:  interval,
	}
}

func parseDifyErrorPolicy(data map[string]any) *ErrorPolicy {
	raw := strings.ToLower(strings.TrimSpace(strVal(data, "error_strategy")))
	switch raw {
	case "fail-branch", "error_branch":
		return &ErrorPolicy{Strategy: ErrorStrategyRouteErrorEdge}
	case "default-value", "default_value":
		defOut := map[string]any{}
		if list, ok := data["default_value"].([]any); ok {
			for _, item := range list {
				if m, ok := asMap(item); ok {
					if k := strVal(m, "key"); k != "" {
						defOut[k] = m["value"]
					}
				}
			}
		}
		return &ErrorPolicy{
			Strategy:      ErrorStrategyContinueDefault,
			DefaultOutput: mustJSON(defOut),
		}
	default:
		return nil
	}
}

func buildDifyLLMChatConfig(data map[string]any) map[string]any {
	cfg := map[string]any{"mode": "chat"}
	if modelMap, ok := asMap(data["model"]); ok {
		if name := strVal(modelMap, "name"); name != "" {
			cfg["model"] = name
		}
		if prov := strVal(modelMap, "provider"); prov != "" {
			cfg["dify_model_provider"] = prov
		}
		if cp, ok := asMap(modelMap["completion_params"]); ok {
			if temp, ok := floatVal(cp["temperature"]); ok {
				cfg["temperature"] = temp
			}
			if mt := intVal(cp["max_tokens"]); mt > 0 {
				cfg["max_tokens"] = mt
			}
		}
	}
	var sysParts, userParts []string
	if prompts, ok := data["prompt_template"].([]any); ok {
		for _, item := range prompts {
			m, ok := asMap(item)
			if !ok {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(strVal(m, "role")))
			text := ConvertDifyTemplate(strVal(m, "text"))
			if text == "" {
				continue
			}
			if role == "system" {
				sysParts = append(sysParts, text)
			} else {
				userParts = append(userParts, text)
			}
		}
	}
	if len(sysParts) > 0 {
		cfg["system_prompt"] = strings.Join(sysParts, "\n")
	}
	if len(userParts) > 0 {
		cfg["prompt"] = strings.Join(userParts, "\n")
	}
	return cfg
}

func buildDifyClassifierConfig(data map[string]any) map[string]any {
	cfg := map[string]any{"mode": "classify"}
	if modelMap, ok := asMap(data["model"]); ok {
		if name := strVal(modelMap, "name"); name != "" {
			cfg["model"] = name
		}
	}
	qSel := extractStringSlice(data["query_variable_selector"])
	if q := convertDifySelectorToTemplate(qSel); q != "" {
		cfg["prompt"] = q
	}
	if instr := ConvertDifyTemplate(strVal(data, "instruction")); instr != "" {
		cfg["system_prompt"] = instr
	}
	cats := make([]LLMCategory, 0)
	if rawClasses, ok := data["classes"].([]any); ok {
		for idx, item := range rawClasses {
			m, ok := asMap(item)
			if !ok {
				continue
			}
			cid := firstStr(strVal(m, "id"), fmt.Sprintf("%d", idx+1))
			label := firstStr(strVal(m, "name"), cid)
			cats = append(cats, LLMCategory{
				ID:          cid,
				Label:       label,
				Description: ConvertDifyTemplate(strVal(m, "description")),
			})
		}
	}
	cfg["categories"] = cats
	return cfg
}

func buildDifyExtractorConfig(data map[string]any) map[string]any {
	cfg := map[string]any{"mode": "extract"}
	if modelMap, ok := asMap(data["model"]); ok {
		if name := strVal(modelMap, "name"); name != "" {
			cfg["model"] = name
		}
	}
	qSel := extractStringSlice(data["query"])
	if q := convertDifySelectorToTemplate(qSel); q != "" {
		cfg["prompt"] = q
	}
	if instr := ConvertDifyTemplate(strVal(data, "instruction")); instr != "" {
		cfg["system_prompt"] = instr
	}
	props := map[string]any{}
	req := make([]string, 0)
	if params, ok := data["parameters"].([]any); ok {
		for _, item := range params {
			m, ok := asMap(item)
			if !ok {
				continue
			}
			name := strVal(m, "name")
			if name == "" {
				continue
			}
			ptype := firstStr(strVal(m, "type"), "string")
			jsonType := mapDifyParamTypeToJSONSchema(ptype)
			prop := map[string]any{"type": jsonType}
			if desc := strVal(m, "description"); desc != "" {
				prop["description"] = desc
			}
			props[name] = prop
			if boolVal(m["required"]) {
				req = append(req, name)
			}
		}
	}
	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(req) > 0 {
		schema["required"] = req
	}
	cfg["response_schema"] = schema
	return cfg
}

func mapDifyParamTypeToJSONSchema(t string) string {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "number":
		return "number"
	case "bool", "boolean":
		return "boolean"
	case "object":
		return "object"
	case "array[string]", "array[number]", "array[object]", "array":
		return "array"
	default:
		return "string"
	}
}

func isSensitiveDifyHTTPHeader(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "authorization", "proxy-authorization", "x-api-key", "api-key":
		return true
	default:
		return false
	}
}

func buildDifyHTTPConfig(data map[string]any) (map[string]any, []string) {
	method := strings.ToUpper(firstStr(strVal(data, "method"), "GET"))
	cfg := map[string]any{
		"method": method,
		"url":    ConvertDifyTemplate(strVal(data, "url")),
	}
	var redacted []string
	if hdrs := parseDifyKeyValueLines(strVal(data, "headers")); len(hdrs) > 0 {
		for k, v := range hdrs {
			if isSensitiveDifyHTTPHeader(k) && strings.TrimSpace(v) != "" && !strings.Contains(v, "{{") {
				delete(hdrs, k)
				redacted = append(redacted, k)
			}
		}
		sort.Strings(redacted)
		if len(hdrs) > 0 {
			cfg["headers"] = hdrs
		}
	}
	if params := parseDifyKeyValueLines(strVal(data, "params")); len(params) > 0 {
		cfg["query_params"] = params
	}
	if bodyMap, ok := asMap(data["body"]); ok {
		btype := strings.ToLower(strings.TrimSpace(strVal(bodyMap, "type")))
		if btype != "" && btype != "none" {
			rawData := bodyMap["data"]
			switch tv := rawData.(type) {
			case string:
				conv := ConvertDifyTemplate(tv)
				if btype == "json" && json.Valid([]byte(conv)) {
					cfg["body"] = json.RawMessage(conv)
				} else {
					cfg["body"] = conv
				}
			case []any:
				if len(tv) > 0 {
					if first, ok := asMap(tv[0]); ok && (btype == "json" || btype == "raw-text") {
						val := ConvertDifyTemplate(strVal(first, "value"))
						if btype == "json" && json.Valid([]byte(val)) {
							cfg["body"] = json.RawMessage(val)
						} else if val != "" {
							cfg["body"] = val
						}
					} else {
						kv := map[string]any{}
						for _, row := range tv {
							if m, ok := asMap(row); ok {
								if k := strVal(m, "key"); k != "" {
									kv[k] = ConvertDifyTemplate(strVal(m, "value"))
								}
							}
						}
						if len(kv) > 0 {
							cfg["body"] = kv
						}
					}
				}
			}
		}
	}
	if timeoutMap, ok := asMap(data["timeout"]); ok {
		total := intVal(timeoutMap["connect"]) + intVal(timeoutMap["read"]) + intVal(timeoutMap["write"])
		if total > 0 {
			cfg["timeout_seconds"] = total
		}
	}
	return cfg, redacted
}

func parseDifyKeyValueLines(raw string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		idx := strings.Index(line, ":")
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:idx])
		v := ConvertDifyTemplate(strings.TrimSpace(line[idx+1:]))
		if k != "" {
			out[k] = v
		}
	}
	return out
}

type difyIfCase struct {
	id   string
	expr string
}

func extractDifyIfElseCases(data map[string]any) []difyIfCase {
	var cases []difyIfCase
	if rawCases, ok := data["cases"].([]any); ok && len(rawCases) > 0 {
		for idx, item := range rawCases {
			m, ok := asMap(item)
			if !ok {
				continue
			}
			cid := firstStr(strVal(m, "case_id"), strVal(m, "id"), fmt.Sprintf("%d", idx+1))
			logic := firstStr(strVal(m, "logical_operator"), "and")
			ex := compileDifyConditionGroup(m["conditions"], logic)
			if ex == "" {
				ex = "true"
			}
			cases = append(cases, difyIfCase{id: cid, expr: ex})
		}
		return cases
	}
	// Legacy Dify 0.1.x format: top-level `conditions` + `logical_operator`.
	if rawConds, ok := data["conditions"]; ok {
		logic := firstStr(strVal(data, "logical_operator"), "and")
		ex := compileDifyConditionGroup(rawConds, logic)
		if ex != "" {
			cases = append(cases, difyIfCase{id: "true", expr: ex})
		}
	}
	return cases
}

func compileDifyConditionGroup(rawConds any, logicalOp string) string {
	list, ok := rawConds.([]any)
	if !ok || len(list) == 0 {
		return ""
	}
	joiner := " && "
	if strings.EqualFold(strings.TrimSpace(logicalOp), "or") {
		joiner = " || "
	}
	parts := make([]string, 0, len(list))
	for _, item := range list {
		m, ok := asMap(item)
		if !ok {
			continue
		}
		lhs := convertDifySelectorToExpr(extractStringSlice(m["variable_selector"]))
		op := strings.ToLower(strings.TrimSpace(strVal(m, "comparison_operator")))
		rhs := formatExprLiteral(m["value"])
		parts = append(parts, buildDifyComparisonExpr(lhs, op, rhs))
	}
	return strings.Join(parts, joiner)
}

func buildDifyComparisonExpr(lhs, op, rhs string) string {
	switch op {
	case "=", "==", "is", "equal":
		return fmt.Sprintf("(%s == %s)", lhs, rhs)
	case "!=", "≠", "is not", "not equal":
		return fmt.Sprintf("(%s != %s)", lhs, rhs)
	case ">":
		return fmt.Sprintf("(float(%s) > float(%s))", lhs, rhs)
	case ">=", "≥":
		return fmt.Sprintf("(float(%s) >= float(%s))", lhs, rhs)
	case "<":
		return fmt.Sprintf("(float(%s) < float(%s))", lhs, rhs)
	case "<=", "≤":
		return fmt.Sprintf("(float(%s) <= float(%s))", lhs, rhs)
	case "contains", "in":
		return fmt.Sprintf("includes(%s, %s)", lhs, rhs)
	case "not contains", "not in":
		return fmt.Sprintf("!includes(%s, %s)", lhs, rhs)
	case "start with":
		return fmt.Sprintf("hasPrefix(%s, %s)", lhs, rhs)
	case "end with":
		return fmt.Sprintf("hasSuffix(%s, %s)", lhs, rhs)
	case "empty", "is empty":
		return fmt.Sprintf("isEmpty(%s)", lhs)
	case "not empty", "is not empty":
		return fmt.Sprintf("!isEmpty(%s)", lhs)
	default:
		return fmt.Sprintf("(%s == %s)", lhs, rhs)
	}
}

func formatExprLiteral(v any) string {
	switch tv := v.(type) {
	case nil:
		return "nil"
	case string:
		b, _ := json.Marshal(ConvertDifyTemplate(tv))
		return string(b)
	case bool:
		if tv {
			return "true"
		}
		return "false"
	case int, int64, float64:
		return fmt.Sprintf("%v", tv)
	default:
		b, _ := json.Marshal(tv)
		return string(b)
	}
}

func mapDifyIterationErrorMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "continue-on-error", "continue":
		return "continue"
	case "remove-abnormal-output", "omit":
		return "omit"
	default:
		return "terminate"
	}
}

func extractDifyLoopVars(raw any) map[string]any {
	out := map[string]any{}
	list, ok := raw.([]any)
	if !ok {
		return out
	}
	for _, item := range list {
		m, ok := asMap(item)
		if !ok {
			continue
		}
		name := strVal(m, "label")
		if name == "" {
			name = strVal(m, "name")
		}
		if name != "" {
			out[name] = convertDifyValueRecursive(m["value"])
		}
	}
	return out
}

func buildDifyAssignerConfig(data map[string]any) map[string]any {
	values := map[string]any{}
	if items, ok := data["items"].([]any); ok {
		for _, item := range items {
			m, ok := asMap(item)
			if !ok {
				continue
			}
			sel := extractStringSlice(m["variable_selector"])
			if len(sel) == 0 {
				continue
			}
			key := sel[len(sel)-1]
			if valSel := extractStringSlice(m["value"]); len(valSel) > 0 && strVal(m, "input_type") == "variable" {
				values[key] = convertDifySelectorToTemplate(valSel)
			} else {
				values[key] = convertDifyValueRecursive(m["value"])
			}
		}
	}
	return map[string]any{"values": values}
}

func extractDifyToolParams(raw any) map[string]any {
	out := map[string]any{}
	m, ok := asMap(raw)
	if !ok {
		return out
	}
	for k, v := range m {
		if sub, ok := asMap(v); ok {
			if val, exists := sub["value"]; exists {
				if strVal(sub, "type") == "variable" {
					if sel := extractStringSlice(val); len(sel) > 0 {
						out[k] = convertDifySelectorToTemplate(sel)
						continue
					}
				}
				out[k] = convertDifyValueRecursive(val)
				continue
			}
		}
		out[k] = convertDifyValueRecursive(v)
	}
	return out
}

func convertDifyOutputs(raw any) map[string]any {
	out := map[string]any{}
	list, ok := raw.([]any)
	if !ok {
		return out
	}
	for _, item := range list {
		m, ok := asMap(item)
		if !ok {
			continue
		}
		name := strVal(m, "variable")
		if name == "" {
			continue
		}
		if sel := extractStringSlice(m["value_selector"]); len(sel) > 0 {
			out[name] = convertDifySelectorToTemplate(sel)
		}
	}
	return out
}

func sanitizeSlugSegment(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	cleaned := strings.Trim(b.String(), "_")
	if cleaned == "" {
		return "unknown"
	}
	return cleaned
}

func asMap(v any) (map[string]any, bool) {
	if v == nil {
		return nil, false
	}
	if m, ok := v.(map[string]any); ok {
		return m, true
	}
	return nil, false
}

func strVal(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return strings.TrimSpace(fmt.Sprintf("%v", v))
}

func intVal(v any) int {
	switch tv := v.(type) {
	case int:
		return tv
	case int64:
		return int(tv)
	case float64:
		return int(tv)
	default:
		return 0
	}
}

func floatVal(v any) (float64, bool) {
	switch tv := v.(type) {
	case float64:
		return tv, true
	case int:
		return float64(tv), true
	case int64:
		return float64(tv), true
	default:
		return 0, false
	}
}

func boolVal(v any) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return false
}

func extractStringSlice(v any) []string {
	switch tv := v.(type) {
	case []string:
		return tv
	case []any:
		out := make([]string, 0, len(tv))
		for _, item := range tv {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func firstStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return b
}
