package workflows

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
)

// MaxN8nJSONBytes caps accepted n8n Workflow JSON payloads at 2 MiB.
const MaxN8nJSONBytes = 2 * 1024 * 1024

// N8nMissingCredential describes a credential reference detected during n8n workflow import
// that must be rebound to an encrypted FDBase Vault workflow credential.
type N8nMissingCredential struct {
	NodeID         string `json:"node_id,omitempty"`
	NodeName       string `json:"node_name,omitempty"`
	CredentialType string `json:"credential_type"`
	CredentialName string `json:"credential_name,omitempty"`
	Kind           string `json:"kind"` // n8n_community | http_bearer | api_key | oauth2 | custom
	Reason         string `json:"reason"`
}

// N8nUnsupportedNode records an n8n node type degraded to a disabled placeholder or flagged
// for manual replacement (such as SUL n8n-nodes-base SaaS nodes or LangChain AI sub-nodes).
type N8nUnsupportedNode struct {
	NodeID      string `json:"node_id"`
	NodeName    string `json:"node_name"`
	N8nType     string `json:"n8n_type"`
	IsLangChain bool   `json:"is_langchain,omitempty"`
	Suggestion  string `json:"suggestion,omitempty"`
	Reason      string `json:"reason"`
}

// N8nImportResult holds the converted Workflow v2 DAG along with structured migration diagnostics.
type N8nImportResult struct {
	WorkflowName       string                 `json:"workflow_name"`
	Description        string                 `json:"description"`
	TriggerType        string                 `json:"trigger_type"`
	TriggerConfig      json.RawMessage        `json:"trigger_config"`
	Graph              WorkflowGraph          `json:"graph"`
	MappedNodes        int                    `json:"mapped_nodes"`
	TotalNodes         int                    `json:"total_nodes"`
	CoveragePercent    float64                `json:"coverage_percent"`
	MissingCredentials []N8nMissingCredential `json:"missing_credentials"`
	UnsupportedNodes   []N8nUnsupportedNode   `json:"unsupported_nodes"`
	Warnings           []string               `json:"warnings"`
}

type n8nWorkflowDoc struct {
	Name        string                                 `json:"name"`
	Nodes       []n8nNode                              `json:"nodes"`
	Connections map[string]map[string][][]n8nConnEntry `json:"connections"`
	PinData     map[string]any                         `json:"pinData"`
	Settings    map[string]any                         `json:"settings"`
	Meta        map[string]any                         `json:"meta"`
}

type n8nNode struct {
	ID               string         `json:"id"`
	Name             string         `json:"name"`
	Type             string         `json:"type"`
	TypeVersion      float64        `json:"typeVersion"`
	Position         []float64      `json:"position"`
	Disabled         bool           `json:"disabled"`
	Notes            string         `json:"notes"`
	Parameters       map[string]any `json:"parameters"`
	Credentials      map[string]any `json:"credentials"`
	OnError          string         `json:"onError"`
	ContinueOnFail   bool           `json:"continueOnFail"`
	RetryOnFail      bool           `json:"retryOnFail"`
	MaxTries         int            `json:"maxTries"`
	WaitBetweenTries int            `json:"waitBetweenTries"`
}

type n8nConnEntry struct {
	Node  string `json:"node"`
	Type  string `json:"type"`
	Index int    `json:"index"`
}

// ImportN8nWorkflow parses an n8n Workflow JSON document (<= 2 MiB) and performs a
// best-effort one-way translation into a validated FDBase Workflow v2 DAG with diagnostics.
func ImportN8nWorkflow(raw []byte) (N8nImportResult, error) {
	res := N8nImportResult{
		TriggerType:        TriggerManual,
		TriggerConfig:      json.RawMessage(`{}`),
		MissingCredentials: []N8nMissingCredential{},
		UnsupportedNodes:   []N8nUnsupportedNode{},
		Warnings:           []string{},
	}

	if len(raw) == 0 {
		return res, fmt.Errorf("%w: n8n workflow json payload is empty", ErrInvalidInput)
	}
	if len(raw) > MaxN8nJSONBytes {
		return res, fmt.Errorf("%w: n8n workflow json exceeds maximum size of %d bytes", ErrInvalidInput, MaxN8nJSONBytes)
	}

	var doc n8nWorkflowDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return res, fmt.Errorf("%w: invalid n8n workflow json: %v", ErrInvalidInput, err)
	}
	if len(doc.Nodes) == 0 {
		return res, fmt.Errorf("%w: n8n workflow json contains no nodes", ErrInvalidInput)
	}

	res.WorkflowName = strings.TrimSpace(doc.Name)
	if res.WorkflowName == "" {
		res.WorkflowName = "Imported n8n Workflow"
	}
	if doc.Meta != nil {
		if desc := strVal(doc.Meta, "description"); desc != "" {
			res.Description = desc
		}
	}

	// Pass 1: assign deterministic unique node IDs and build name -> ID lookup.
	nodeNameToID := make(map[string]string, len(doc.Nodes))
	usedIDs := make(map[string]bool, len(doc.Nodes))
	resolvedIDs := make([]string, len(doc.Nodes))
	for i, nn := range doc.Nodes {
		if isN8nStickyNote(nn.Type) {
			continue
		}
		baseID := strings.TrimSpace(nn.ID)
		if baseID == "" {
			baseID = sanitizeSlugSegment(firstStr(nn.Name, fmt.Sprintf("node_%d", i+1)))
		}
		cand := baseID
		for suffix := 2; usedIDs[cand]; suffix++ {
			cand = fmt.Sprintf("%s_%d", baseID, suffix)
		}
		usedIDs[cand] = true
		resolvedIDs[i] = cand
		if nm := strings.TrimSpace(nn.Name); nm != "" {
			nodeNameToID[nm] = cand
		}
	}

	// Pass 2: convert each executable n8n node.
	nodes := make([]WorkflowNode, 0, len(doc.Nodes))
	nodeByID := make(map[string]WorkflowNode, len(doc.Nodes))
	switchCaseIDs := make(map[string][]string)
	splitBatchIDs := make(map[string]bool)

	for i, nn := range doc.Nodes {
		if isN8nStickyNote(nn.Type) {
			continue
		}
		res.TotalNodes++
		if len(nodes) >= MaxDAGNodes {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Graph exceeds FDBase max node limit (%d); remaining nodes were truncated.", MaxDAGNodes))
			break
		}

		id := resolvedIDs[i]
		title := firstStr(nn.Name, nn.Type, id)
		pos := NodePosition{}
		if len(nn.Position) >= 2 {
			pos = NodePosition{X: nn.Position[0], Y: nn.Position[1]}
		}

		wfNode := WorkflowNode{
			ID:          id,
			Name:        title,
			Position:    pos,
			Disabled:    nn.Disabled,
			Retry:       parseN8nRetry(nn),
			ErrorPolicy: parseN8nErrorPolicy(nn),
		}

		if doc.PinData != nil {
			if pd, ok := doc.PinData[nn.Name]; ok && pd != nil {
				wfNode.PinData = mustJSON(pd)
			} else if pd, ok := doc.PinData[nn.ID]; ok && pd != nil {
				wfNode.PinData = mustJSON(pd)
			}
		}

		for credType, credVal := range nn.Credentials {
			credName := ""
			if cm, ok := asMap(credVal); ok {
				credName = firstStr(strVal(cm, "name"), strVal(cm, "id"))
			}
			res.MissingCredentials = append(res.MissingCredentials, N8nMissingCredential{
				NodeID:         id,
				NodeName:       title,
				CredentialType: credType,
				CredentialName: credName,
				Kind:           inferN8nCredentialKind(credType),
				Reason:         "n8n credentials cannot be exported with plaintext secrets; bind an encrypted FDBase Vault workflow credential.",
			})
		}

		var complexExprs []string
		params := convertN8nMapRecursive(nn.Parameters, nodeNameToID, &complexExprs, 0)
		for _, exprSample := range complexExprs {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q: complex n8n JS expression %q preserved verbatim; review or move to a QuickJS code node.", title, truncateWarnSample(exprSample, 80)))
		}

		mapped, cfgMap, cases := mapN8nNode(nn, id, title, params, &res)
		if len(cases) > 0 {
			switchCaseIDs[id] = cases
		}
		wfNode.Type = strVal(cfgMap, "__fdbase_node_type__")
		delete(cfgMap, "__fdbase_node_type__")
		if boolVal(cfgMap["__fdbase_force_disabled__"]) {
			wfNode.Disabled = true
			delete(cfgMap, "__fdbase_force_disabled__")
		}
		if boolVal(cfgMap["__fdbase_split_batches__"]) {
			splitBatchIDs[id] = true
			delete(cfgMap, "__fdbase_split_batches__")
		}
		if wfNode.Type == NodeTypeMerge {
			wfNode.JoinMode = JoinModeAll
		}
		if mapped {
			res.MappedNodes++
		}
		wfNode.Config = mustJSON(cfgMap)
		nodes = append(nodes, wfNode)
		nodeByID[id] = wfNode
	}

	if len(nodes) == 0 {
		return res, fmt.Errorf("%w: n8n workflow json has no importable nodes", ErrInvalidInput)
	}

	// Pass 3: translate connections, intercept ai_* links, and fold cycle back-edges.
	edges := translateN8nConnections(doc.Connections, nodeNameToID, nodeByID, switchCaseIDs, splitBatchIDs, &res)

	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes:         nodes,
		Edges:         edges,
	}
	if doc.Settings != nil {
		if errWf := strVal(doc.Settings, "errorWorkflow"); errWf != "" {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Workflow settings reference n8n errorWorkflow %q; rebind settings.error_workflow_id to an FDBase workflow UUID.", errWf))
		}
	}
	graph = NormalizeWorkflowGraph(graph)

	if err := ValidateWorkflowGraph(graph); err != nil {
		return res, fmt.Errorf("%w: imported n8n graph failed validation: %v", ErrInvalidGraph, err)
	}

	res.Graph = graph
	if res.TotalNodes > 0 {
		pct := float64(res.MappedNodes) * 100.0 / float64(res.TotalNodes)
		res.CoveragePercent = math.Round(pct*10) / 10
	}
	return res, nil
}

func mapN8nNode(nn n8nNode, id, title string, params map[string]any, res *N8nImportResult) (bool, map[string]any, []string) {
	rawType := strings.TrimSpace(nn.Type)
	lowerType := strings.ToLower(rawType)
	cfg := map[string]any{}

	// 1. Explicitly intercept LangChain AI nodes (supplyData / ai_* incompatible across processes).
	if strings.Contains(lowerType, "nodes-langchain") || strings.HasPrefix(lowerType, "@n8n/n8n-nodes-langchain.") {
		suggestion := "Replace with FDBase native llm_chat, llm_classify, llm_extract, agent_prompt, or kb_search nodes (or MCP tools)."
		reason := fmt.Sprintf("n8n LangChain node %q relies on in-process supplyData()/ai_* sub-node bindings and is not supported cross-process.", rawType)
		res.UnsupportedNodes = append(res.UnsupportedNodes, N8nUnsupportedNode{
			NodeID:      id,
			NodeName:    title,
			N8nType:     rawType,
			IsLangChain: true,
			Suggestion:  suggestion,
			Reason:      reason,
		})
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): %s %s", title, rawType, reason, suggestion))
		cfg["__fdbase_node_type__"] = NodeTypeSet
		cfg["__fdbase_force_disabled__"] = true
		cfg["_n8n_unsupported_type"] = rawType
		cfg["_n8n_langchain_intercepted"] = true
		cfg["_n8n_suggestion"] = suggestion
		return false, cfg, nil
	}

	pkgName, shortName := splitN8nNodeType(rawType)
	switch strings.ToLower(shortName) {
	case "manualtrigger":
		cfg["__fdbase_node_type__"] = NodeTypeTrigger
		cfg["trigger_type"] = TriggerManual
		return true, cfg, nil

	case "scheduletrigger", "cron":
		cfg["__fdbase_node_type__"] = NodeTypeTrigger
		res.TriggerType = TriggerSchedule
		cronExpr := extractN8nCronExpr(params)
		tcfg := map[string]any{"source": "n8n_schedule", "cron_expression": cronExpr}
		res.TriggerConfig = mustJSON(tcfg)
		cfg["trigger_type"] = TriggerSchedule
		cfg["cron_expression"] = cronExpr
		if cronExpr == "" {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): schedule interval could not be mapped to a single cron expression; verify schedule in FDBase.", title, rawType))
		}
		return true, cfg, nil

	case "webhook", "formtrigger":
		cfg["__fdbase_node_type__"] = NodeTypeTrigger
		res.TriggerType = TriggerWebhook
		tcfg := map[string]any{
			"source":        "n8n_" + strings.ToLower(shortName),
			"method":        strings.ToUpper(firstStr(strVal(params, "httpMethod"), "POST")),
			"original_path": strVal(params, "path"),
		}
		res.TriggerConfig = mustJSON(tcfg)
		cfg["trigger_type"] = TriggerWebhook
		cfg["webhook"] = tcfg
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): FDBase will generate a new HMAC-signed webhook URL upon save.", title, rawType))
		return true, cfg, nil

	case "if":
		cfg["__fdbase_node_type__"] = NodeTypeIfElse
		cfg["expr"] = compileN8nIfExpr(params)
		return true, cfg, nil

	case "switch":
		cfg["__fdbase_node_type__"] = NodeTypeSwitch
		cases, caseIDs := buildN8nSwitchCases(params)
		cfg["cases"] = cases
		return true, cfg, caseIDs

	case "merge":
		cfg["__fdbase_node_type__"] = NodeTypeMerge
		mode := "object"
		if strings.EqualFold(strVal(params, "mode"), "append") {
			mode = "array"
		}
		cfg["mode"] = mode
		return true, cfg, nil

	case "set", "editfields":
		cfg["__fdbase_node_type__"] = NodeTypeTransform
		cfg["values"] = extractN8nSetValues(params)
		return true, cfg, nil

	case "noop":
		cfg["__fdbase_node_type__"] = NodeTypeTransform
		cfg["values"] = map[string]any{}
		return true, cfg, nil

	case "code", "function", "functionitem":
		cfg["__fdbase_node_type__"] = NodeTypeCode
		lang := "javascript"
		if strings.HasPrefix(strings.ToLower(strVal(params, "language")), "python") {
			lang = "python"
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): Python code node requires Tier 3 UID 10002 sandbox or rewrite to QuickJS JavaScript.", title, rawType))
		}
		codeSrc := firstStr(strVal(params, "jsCode"), strVal(params, "pythonCode"), strVal(params, "functionCode"))
		if strings.Contains(codeSrc, "$input") || strings.Contains(codeSrc, "$items") || strings.Contains(codeSrc, "$(") {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): script references n8n globals ($input/$items/$); adapt to FDBase input/trigger context.", title, rawType))
		}
		cfg["language"] = lang
		cfg["code"] = codeSrc
		return true, cfg, nil

	case "wait":
		resume := strings.ToLower(strVal(params, "resume"))
		if resume == "webhook" || resume == "form" {
			cfg["__fdbase_node_type__"] = NodeTypeWaitWebhook
			cfg["resume_mode"] = resume
		} else {
			cfg["__fdbase_node_type__"] = NodeTypeWaitTimer
			if dt := strVal(params, "dateTime"); dt != "" {
				cfg["until"] = dt
			} else {
				cfg["delay_seconds"] = computeN8nWaitSeconds(params)
			}
		}
		return true, cfg, nil

	case "splitinbatches":
		cfg["__fdbase_node_type__"] = NodeTypeIteration
		cfg["__fdbase_split_batches__"] = true
		cfg["max_concurrency"] = 1
		cfg["error_mode"] = "terminate"
		if bs := intVal(params["batchSize"]); bs > 0 {
			cfg["batch_size"] = bs
		}
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (splitInBatches): mapped to FDBase iteration container; cycle back-edges will be folded—move loop-body nodes inside the iteration container.", title))
		return true, cfg, nil

	case "executeworkflow":
		cfg["__fdbase_node_type__"] = NodeTypeSubWorkflow
		wfID := strVal(params, "workflowId")
		if wm, ok := asMap(params["workflowId"]); ok {
			wfID = firstStr(strVal(wm, "value"), strVal(wm, "id"))
		}
		cfg["workflow_id"] = wfID
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (executeWorkflow): rebind workflow_id %q to an FDBase workflow UUID in the same space.", title, wfID))
		return true, cfg, nil

	case "respondtowebhook":
		cfg["__fdbase_node_type__"] = NodeTypeEnd
		if rw := strVal(params, "respondWith"); rw != "" {
			cfg["respond_with"] = rw
		}
		if rb, ok := params["responseBody"]; ok {
			cfg["response_body"] = rb
		}
		return true, cfg, nil

	case "httprequest":
		cfg["__fdbase_node_type__"] = NodeTypeHTTPRequest
		httpCfg, redacted := buildN8nHTTPConfig(params)
		for k, v := range httpCfg {
			cfg[k] = v
		}
		for _, hk := range redacted {
			kind := CredentialKindAPIKey
			if strings.EqualFold(hk, "authorization") || strings.EqualFold(hk, "proxy-authorization") {
				kind = CredentialKindHTTPBearer
			}
			res.MissingCredentials = append(res.MissingCredentials, N8nMissingCredential{
				NodeID:         id,
				NodeName:       title,
				CredentialType: "http:header:" + strings.ToLower(hk),
				Kind:           kind,
				Reason:         "Hardcoded sensitive HTTP header stripped on import; bind an encrypted Workflow Credential.",
			})
		}
		return true, cfg, nil
	}

	// Community third-party n8n-nodes-* package -> active tool node with ecosystem=n8n_community.
	if isN8nCommunityPackage(pkgName) {
		cfg["__fdbase_node_type__"] = NodeTypeTool
		cfg["tool_name"] = fmt.Sprintf("n8n__%s__%s", sanitizeSlugSegment(pkgName), sanitizeSlugSegment(shortName))
		cfg["ecosystem"] = CredentialKindN8NCommunity
		cfg["original_n8n_type"] = rawType
		cfg["arguments"] = params
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): mapped to n8n community tool; install the MIT-licensed package in ext-js-connectors.", title, rawType))
		return true, cfg, nil
	}

	// Official SUL n8n-nodes-base.* SaaS node: degrade to disabled tool placeholder to respect SUL license boundary.
	if strings.EqualFold(pkgName, "n8n-nodes-base") {
		suggestion := "Bind an Activepieces MIT piece (ext-js-connectors), Dify plugin (ext-dify-runtime), or MCP tool equivalent."
		reason := fmt.Sprintf("n8n built-in node %q belongs to SUL-licensed n8n-nodes-base and cannot be bundled; degraded to disabled tool placeholder.", rawType)
		cfg["__fdbase_node_type__"] = NodeTypeTool
		cfg["__fdbase_force_disabled__"] = true
		cfg["tool_name"] = fmt.Sprintf("n8n__%s__%s", sanitizeSlugSegment(pkgName), sanitizeSlugSegment(shortName))
		cfg["ecosystem"] = CredentialKindN8NCommunity
		cfg["original_n8n_type"] = rawType
		cfg["arguments"] = params
		res.UnsupportedNodes = append(res.UnsupportedNodes, N8nUnsupportedNode{
			NodeID:     id,
			NodeName:   title,
			N8nType:    rawType,
			Suggestion: suggestion,
			Reason:     reason,
		})
		res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): %s %s", title, rawType, reason, suggestion))
		return false, cfg, nil
	}

	reason := fmt.Sprintf("n8n node type %q is not recognized; degraded to disabled placeholder.", rawType)
	cfg["__fdbase_node_type__"] = NodeTypeSet
	cfg["__fdbase_force_disabled__"] = true
	cfg["_n8n_unsupported_type"] = rawType
	res.UnsupportedNodes = append(res.UnsupportedNodes, N8nUnsupportedNode{
		NodeID:   id,
		NodeName: title,
		N8nType:  rawType,
		Reason:   reason,
	})
	res.Warnings = append(res.Warnings, fmt.Sprintf("Node %q (%s): %s", title, rawType, reason))
	return false, cfg, nil
}

func translateN8nConnections(
	conns map[string]map[string][][]n8nConnEntry,
	nodeNameToID map[string]string,
	nodeByID map[string]WorkflowNode,
	switchCaseIDs map[string][]string,
	splitBatchIDs map[string]bool,
	res *N8nImportResult,
) []WorkflowEdge {
	srcNames := make([]string, 0, len(conns))
	for k := range conns {
		srcNames = append(srcNames, k)
	}
	sort.Strings(srcNames)

	edges := make([]WorkflowEdge, 0)
	seen := make(map[string]bool)
	adj := make(map[string][]string, len(nodeByID))
	edgeSeq := 0

	for _, srcName := range srcNames {
		byType := conns[srcName]
		connTypes := make([]string, 0, len(byType))
		for ct := range byType {
			connTypes = append(connTypes, ct)
		}
		sort.Strings(connTypes)

		srcID := nodeNameToID[strings.TrimSpace(srcName)]
		srcNode, srcOK := nodeByID[srcID]

		for _, ct := range connTypes {
			if ct != "main" {
				if strings.HasPrefix(strings.ToLower(ct), "ai_") {
					res.Warnings = append(res.Warnings, fmt.Sprintf("Dropped n8n AI sub-node connection %q from %q; configure FDBase native llm_* / agent_prompt / kb_search or MCP tools instead.", ct, srcName))
				} else {
					res.Warnings = append(res.Warnings, fmt.Sprintf("Skipped non-main n8n connection type %q from %q.", ct, srcName))
				}
				continue
			}
			if !srcOK {
				continue
			}
			outputs := byType[ct]
			for outIdx, targets := range outputs {
				for _, target := range targets {
					dstID := nodeNameToID[strings.TrimSpace(target.Node)]
					if dstID == "" || dstID == srcID {
						continue
					}
					if _, dstOK := nodeByID[dstID]; !dstOK {
						continue
					}
					if srcNode.Type == NodeTypeEnd {
						res.Warnings = append(res.Warnings, fmt.Sprintf("Dropped outgoing edge from end node %q to %q.", srcNode.Name, target.Node))
						continue
					}
					if n8nGraphCanReach(adj, dstID, srcID) {
						if splitBatchIDs[dstID] || splitBatchIDs[srcID] {
							res.Warnings = append(res.Warnings, fmt.Sprintf("Folded splitInBatches cycle back-edge %q -> %q; place loop-body nodes inside the iteration container.", srcNode.Name, target.Node))
						} else {
							res.Warnings = append(res.Warnings, fmt.Sprintf("Dropped cyclic edge %q -> %q to preserve Workflow v2 DAG acyclicity.", srcNode.Name, target.Node))
						}
						continue
					}

					srcHandle := mapN8nSourceHandle(srcNode, outIdx, len(outputs), switchCaseIDs[srcID])
					dstHandle := "default"
					if target.Index > 0 {
						dstHandle = fmt.Sprintf("in_%d", target.Index)
					}
					key := srcID + "|" + srcHandle + "->" + dstID + "|" + dstHandle
					if seen[key] {
						continue
					}
					seen[key] = true
					edgeSeq++
					edges = append(edges, WorkflowEdge{
						ID:           fmt.Sprintf("n8n_edge_%d", edgeSeq),
						Source:       srcID,
						SourceHandle: srcHandle,
						Target:       dstID,
						TargetHandle: dstHandle,
					})
					adj[srcID] = append(adj[srcID], dstID)
				}
			}
		}
	}
	return edges
}
