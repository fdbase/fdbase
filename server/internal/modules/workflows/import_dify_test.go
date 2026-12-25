package workflows

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestConvertDifyTemplate(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"Hello {{#start_1.user_name#}}!", "Hello {{nodes.start_1.user_name}}!"},
		{"Query: {{#sys.query#}}, Secret: {{#env.API_KEY#}}", "Query: {{trigger.query}}, Secret: {{vars.API_KEY}}"},
		{"Nested: {{#http_1.body.items#}} and {{#llm_2.text#}}", "Nested: {{nodes.http_1.body.items}} and {{nodes.llm_2.text}}"},
		{"Plain text without templates", "Plain text without templates"},
	}
	for _, tc := range cases {
		if got := ConvertDifyTemplate(tc.in); got != tc.want {
			t.Fatalf("ConvertDifyTemplate(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestImportDifyYAML_FullV070WorkflowAndDiagnostics(t *testing.T) {
	yamlDoc := `
version: "0.7.0"
kind: app
app:
  name: Enterprise RAG & Approval Pipeline
  mode: workflow
  description: Classifies customer ticket, queries KB, invokes Slack tool, and awaits approval.
workflow:
  environment_variables:
    - id: env-1
      name: SLACK_SIGNING_KEY
      value_type: secret
      value: ""
  graph:
    viewport:
      x: 12
      y: 24
      zoom: 0.9
    nodes:
      - id: n_start
        position: { x: 0, y: 100 }
        data:
          type: start
          title: Ticket Input
          variables:
            - variable: query
              type: string
      - id: n_kb
        position: { x: 220, y: 100 }
        data:
          type: knowledge-retrieval
          title: Policy Lookup
          query_variable_selector: [n_start, query]
          dataset_ids: ["enc-ds-001", "enc-ds-002"]
          multiple_retrieval_config:
            top_k: 6
            score_threshold: 0.55
      - id: n_cls
        position: { x: 440, y: 100 }
        data:
          type: question-classifier
          title: Intent Router
          model: { provider: openai, name: gpt-4o }
          query_variable_selector: [n_start, query]
          classes:
            - id: billing
              name: Billing
            - id: tech
              name: Technical
      - id: n_if
        position: { x: 660, y: 0 }
        data:
          type: if-else
          title: High Value Check
          cases:
            - case_id: high_val
              logical_operator: and
              conditions:
                - variable_selector: [n_start, amount]
                  comparison_operator: ">"
                  value: 1000
      - id: n_extract
        position: { x: 660, y: 200 }
        data:
          type: parameter-extractor
          title: Extract Ticket Fields
          model: { provider: openai, name: gpt-4o-mini }
          query: [n_start, query]
          parameters:
            - name: priority
              type: string
              required: true
      - id: n_http
        position: { x: 880, y: 0 }
        data:
          type: http-request
          title: CRM Lookup
          method: post
          url: "https://crm.example.com/lookup?q={{#n_start.query#}}"
          headers: "X-Trace: {{#n_start.trace_id#}}"
          authorization:
            type: api-key
          body:
            type: json
            data: '{"q":"{{#n_start.query#}}"}'
          retry_config:
            retry_enabled: true
            max_retries: 3
            retry_interval: 1500
          error_strategy: fail-branch
      - id: n_code
        position: { x: 880, y: 200 }
        data:
          type: code
          title: Normalize Payload
          code_language: javascript
          code: "function main(args) { return { ok: true }; }"
      - id: n_iter
        position: { x: 1100, y: 200 }
        data:
          type: iteration
          title: Batch Enrich
          iterator_selector: [n_kb, results]
          is_parallel: true
          parallel_nums: 4
          error_handle_mode: continue-on-error
      - id: n_iter_start
        parentId: n_iter
        position: { x: 20, y: 20 }
        data:
          type: iteration-start
          title: Iter Start
      - id: n_iter_llm
        parentId: n_iter
        position: { x: 140, y: 20 }
        data:
          type: llm
          title: Summarize Chunk
          model:
            provider: openai
            name: gpt-4o-mini
            completion_params:
              temperature: 0.2
              max_tokens: 512
          prompt_template:
            - role: system
              text: "You are a helpful analyst."
            - role: user
              text: "Summarize: {{#n_kb.result#}}"
      - id: n_loop
        position: { x: 1100, y: 400 }
        data:
          type: loop
          title: Retry Poll
          loop_count: 5
          break_conditions:
            - variable_selector: [n_code, done]
              comparison_operator: is
              value: true
      - id: n_loop_start
        parentId: n_loop
        position: { x: 20, y: 20 }
        data:
          type: loop-start
      - id: n_loop_end
        parentId: n_loop
        position: { x: 160, y: 20 }
        data:
          type: loop-end
      - id: n_merge
        position: { x: 1320, y: 100 }
        data:
          type: variable-aggregator
          title: Merge Branches
          variables:
            - [n_http, body]
            - [n_iter, output]
      - id: n_tool
        position: { x: 1540, y: 100 }
        data:
          type: tool
          title: Notify Slack
          provider_id: langgenius/slack
          provider_type: builtin
          tool_name: send_message
          tool_parameters:
            text:
              type: mixed
              value: "Summary: {{#n_iter_llm.text#}}"
      - id: n_human
        position: { x: 1760, y: 100 }
        data:
          type: human-input
          title: Manager Approval
          form_content: "Approve payout for {{#n_start.query#}}?"
      - id: n_unsupported
        position: { x: 1760, y: 260 }
        data:
          type: document-extractor
          title: Legacy Doc Extractor
      - id: n_end
        position: { x: 1980, y: 100 }
        data:
          type: end
          title: Final Output
          outputs:
            - variable: summary
              value_selector: [n_tool, text]
    edges:
      - id: e1
        source: n_start
        target: n_kb
        sourceHandle: source
      - id: e2
        source: n_kb
        target: n_cls
      - id: e3
        source: n_cls
        target: n_if
        sourceHandle: billing
      - id: e4
        source: n_cls
        target: n_extract
        sourceHandle: tech
      - id: e5
        source: n_if
        target: n_http
        sourceHandle: high_val
      - id: e6
        source: n_if
        target: n_code
        sourceHandle: "false"
      - id: e7
        source: n_http
        target: n_unsupported
        sourceHandle: fail-branch
      - id: e8
        source: n_extract
        target: n_code
      - id: e9
        source: n_code
        target: n_iter
      - id: e10
        source: n_iter_start
        target: n_iter_llm
      - id: e11
        source: n_code
        target: n_loop
      - id: e12
        source: n_loop_start
        target: n_loop_end
      - id: e13
        source: n_http
        target: n_merge
      - id: e14
        source: n_iter
        target: n_merge
      - id: e15
        source: n_merge
        target: n_tool
      - id: e16
        source: n_tool
        target: n_human
      - id: e17
        source: n_human
        target: n_end
        sourceHandle: approved
`

	res, err := ImportDifyYAML([]byte(yamlDoc))
	if err != nil {
		t.Fatalf("ImportDifyYAML failed: %v", err)
	}
	if res.WorkflowName != "Enterprise RAG & Approval Pipeline" {
		t.Fatalf("WorkflowName = %q", res.WorkflowName)
	}
	if res.DSLVersion != "0.7.0" || res.TriggerType != TriggerManual {
		t.Fatalf("unexpected dsl/trigger: version=%q trigger=%q", res.DSLVersion, res.TriggerType)
	}
	// 18 raw nodes - 2 synthetic start nodes = 16 real nodes; 15 mapped + 1 unsupported = 93.8% coverage.
	if res.TotalNodes != 16 || res.MappedNodes != 15 {
		t.Fatalf("expected MappedNodes=15 TotalNodes=16, got %d/%d (coverage=%.1f%%)", res.MappedNodes, res.TotalNodes, res.CoveragePercent)
	}
	if res.CoveragePercent < 90.0 {
		t.Fatalf("expected high coverage >= 90%%, got %.1f%%", res.CoveragePercent)
	}
	if err := ValidateWorkflowGraph(res.Graph); err != nil {
		t.Fatalf("imported graph failed ValidateWorkflowGraph: %v", err)
	}

	// Verify node type mappings.
	nodeMap := make(map[string]WorkflowNode, len(res.Graph.Nodes))
	for _, n := range res.Graph.Nodes {
		nodeMap[n.ID] = n
	}
	wantTypes := map[string]string{
		"n_start":       NodeTypeTrigger,
		"n_kb":          StepTypeKBSearch,
		"n_cls":         NodeTypeLLMClassify,
		"n_if":          NodeTypeIfElse,
		"n_extract":     NodeTypeLLMExtract,
		"n_http":        NodeTypeHTTPRequest,
		"n_code":        NodeTypeCode,
		"n_iter":        NodeTypeIteration,
		"n_iter_llm":    NodeTypeLLMChat,
		"n_loop":        NodeTypeLoop,
		"n_loop_end":    NodeTypeEnd,
		"n_merge":       NodeTypeMerge,
		"n_tool":        NodeTypeTool,
		"n_human":       StepTypeApprovalGate,
		"n_unsupported": NodeTypeSet,
		"n_end":         NodeTypeEnd,
	}
	for id, wantType := range wantTypes {
		got, ok := nodeMap[id]
		if !ok {
			t.Fatalf("missing mapped node %q", id)
		}
		if got.Type != wantType {
			t.Fatalf("node %q type = %q, want %q", id, got.Type, wantType)
		}
	}
	if !nodeMap["n_unsupported"].Disabled {
		t.Fatal("unsupported node must be degraded with disabled=true")
	}
	if nodeMap["n_iter_llm"].ParentID != "n_iter" {
		t.Fatalf("n_iter_llm parent_id = %q, want n_iter", nodeMap["n_iter_llm"].ParentID)
	}
	if nodeMap["n_http"].Retry == nil || nodeMap["n_http"].Retry.MaxRetries != 3 {
		t.Fatalf("expected retry policy on n_http, got %+v", nodeMap["n_http"].Retry)
	}
	if nodeMap["n_http"].ErrorPolicy == nil || nodeMap["n_http"].ErrorPolicy.Strategy != ErrorStrategyRouteErrorEdge {
		t.Fatalf("expected route_error_edge error policy on n_http, got %+v", nodeMap["n_http"].ErrorPolicy)
	}

	// Verify template translation inside LLM & HTTP & Tool configs.
	if !strings.Contains(string(nodeMap["n_iter_llm"].Config), "{{nodes.n_kb.result}}") {
		t.Fatalf("expected translated template in n_iter_llm config: %s", nodeMap["n_iter_llm"].Config)
	}
	if !strings.Contains(string(nodeMap["n_http"].Config), "{{nodes.n_start.query}}") {
		t.Fatalf("expected translated template in n_http config: %s", nodeMap["n_http"].Config)
	}
	if !strings.Contains(string(nodeMap["n_tool"].Config), "{{nodes.n_iter_llm.text}}") {
		t.Fatalf("expected translated template in n_tool config: %s", nodeMap["n_tool"].Config)
	}

	// Verify diagnostics report missing credentials (env secret + http auth + tool), missing KBs, and unsupported nodes.
	if len(res.MissingKnowledgeBases) != 1 || res.MissingKnowledgeBases[0].NodeID != "n_kb" {
		t.Fatalf("expected 1 missing KB diagnostic for n_kb, got %+v", res.MissingKnowledgeBases)
	}
	if len(res.MissingCredentials) != 3 {
		t.Fatalf("expected 3 missing credentials (env_secret, http, dify_plugin), got %+v", res.MissingCredentials)
	}
	if len(res.UnsupportedNodes) != 1 || res.UnsupportedNodes[0].DifyType != "document-extractor" {
		t.Fatalf("expected 1 unsupported node diagnostic, got %+v", res.UnsupportedNodes)
	}

	// Verify synthetic iteration-start edge was rewired to container loop_body handle and fail-branch -> error.
	foundLoopBody := false
	foundErrorEdge := false
	foundClassifyCase := false
	for _, e := range res.Graph.Edges {
		if e.Source == "n_iter" && e.Target == "n_iter_llm" && e.SourceHandle == "loop_body" {
			foundLoopBody = true
		}
		if e.Source == "n_http" && e.Target == "n_unsupported" && e.SourceHandle == "error" {
			foundErrorEdge = true
		}
		if e.Source == "n_cls" && e.Target == "n_if" && e.SourceHandle == "case_billing" {
			foundClassifyCase = true
		}
	}
	if !foundLoopBody || !foundErrorEdge || !foundClassifyCase {
		t.Fatalf("missing expected normalized edges: loopBody=%v errorEdge=%v classifyCase=%v edges=%+v",
			foundLoopBody, foundErrorEdge, foundClassifyCase, res.Graph.Edges)
	}
}

func TestImportDifyYAML_TriggersAndChatflowAnswerMidFlow(t *testing.T) {
	t.Run("trigger-webhook", func(t *testing.T) {
		doc := `
version: "0.7.0"
kind: app
app:
  name: Webhook Flow
  mode: workflow
workflow:
  graph:
    nodes:
      - id: w1
        data: { type: trigger-webhook, title: Inbound Hook, method: POST }
      - id: e1
        data: { type: end, title: Done }
    edges:
      - { id: ed1, source: w1, target: e1 }
`
		res, err := ImportDifyYAML([]byte(doc))
		if err != nil {
			t.Fatalf("ImportDifyYAML webhook failed: %v", err)
		}
		if res.TriggerType != TriggerWebhook {
			t.Fatalf("TriggerType = %q, want webhook", res.TriggerType)
		}
	})

	t.Run("trigger-schedule", func(t *testing.T) {
		doc := `
version: "0.7.0"
kind: app
app:
  name: Nightly Digest
  mode: workflow
workflow:
  graph:
    nodes:
      - id: s1
        data: { type: trigger-schedule, title: Cron, cron_expression: "0 9 * * 1-5", timezone: "Asia/Shanghai" }
      - id: e1
        data: { type: end, title: Done }
    edges:
      - { id: ed1, source: s1, target: e1 }
`
		res, err := ImportDifyYAML([]byte(doc))
		if err != nil {
			t.Fatalf("ImportDifyYAML schedule failed: %v", err)
		}
		if res.TriggerType != TriggerSchedule || !strings.Contains(string(res.TriggerConfig), "0 9 * * 1-5") {
			t.Fatalf("unexpected schedule trigger: %q %s", res.TriggerType, res.TriggerConfig)
		}
	})

	t.Run("trigger-plugin", func(t *testing.T) {
		doc := `
version: "0.7.0"
kind: app
app:
  name: GitHub PR Event
  mode: workflow
workflow:
  graph:
    nodes:
      - id: p1
        data: { type: trigger-plugin, title: PR Opened, provider_id: langgenius/github, event_name: pull_request }
      - id: e1
        data: { type: end, title: Done }
    edges:
      - { id: ed1, source: p1, target: e1 }
`
		res, err := ImportDifyYAML([]byte(doc))
		if err != nil {
			t.Fatalf("ImportDifyYAML trigger-plugin failed: %v", err)
		}
		if res.TriggerType != TriggerEvent {
			t.Fatalf("TriggerType = %q, want event", res.TriggerType)
		}
		var tc map[string]any
		_ = json.Unmarshal(res.TriggerConfig, &tc)
		if tc["event_type"] != "ext.ext-dify-runtime.langgenius_github.pull_request" {
			t.Fatalf("unexpected trigger-plugin event_type: %+v", tc)
		}
		if len(res.MissingCredentials) != 1 || res.MissingCredentials[0].Kind != "trigger_plugin" {
			t.Fatalf("expected trigger_plugin missing credential, got %+v", res.MissingCredentials)
		}
	})

	t.Run("chatflow mid-flow answer and multi-branch if-else", func(t *testing.T) {
		doc := `
app:
  name: Legacy Chatflow
  mode: advanced-chat
workflow:
  graph:
    nodes:
      - id: st
        data: { type: start, title: Start }
      - id: br
        data:
          type: if-else
          title: Multi Branch
          cases:
            - case_id: c1
              logical_operator: and
              conditions: [{ variable_selector: [sys, query], comparison_operator: contains, value: refund }]
            - case_id: c2
              logical_operator: and
              conditions: [{ variable_selector: [sys, query], comparison_operator: contains, value: invoice }]
      - id: a1
        data: { type: answer, title: Interim Reply, answer: "Checking {{#sys.query#}}..." }
      - id: a2
        data: { type: answer, title: Final Reply, answer: "Done!" }
    edges:
      - { id: e1, source: st, target: br }
      - { id: e2, source: br, target: a1, sourceHandle: c1 }
      - { id: e3, source: br, target: a2, sourceHandle: "false" }
      - { id: e4, source: a1, target: a2 }
`
		res, err := ImportDifyYAML([]byte(doc))
		if err != nil {
			t.Fatalf("ImportDifyYAML chatflow failed: %v", err)
		}
		if res.DSLVersion != "0.1.0" {
			t.Fatalf("expected default version 0.1.0, got %q", res.DSLVersion)
		}
		if err := ValidateWorkflowGraph(res.Graph); err != nil {
			t.Fatalf("chatflow graph validation failed: %v", err)
		}
		types := map[string]string{}
		for _, n := range res.Graph.Nodes {
			types[n.ID] = n.Type
		}
		if types["br"] != NodeTypeSwitch || types["a1"] != NodeTypeSet || types["a2"] != NodeTypeEnd {
			t.Fatalf("unexpected node types for chatflow: %+v", types)
		}
	})
}

func TestImportDifyYAML_RejectsEmptyOversizedOrInvalid(t *testing.T) {
	if _, err := ImportDifyYAML(nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty yaml, got %v", err)
	}
	if _, err := ImportDifyYAML(bytes.Repeat([]byte("a"), MaxDifyYAMLBytes+1)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >2MiB yaml, got %v", err)
	}
	if _, err := ImportDifyYAML([]byte(":::not valid yaml::: [")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for malformed yaml, got %v", err)
	}
	if _, err := ImportDifyYAML([]byte("version: '0.7.0'\nkind: app\napp:\n  name: Empty\n")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for missing graph nodes, got %v", err)
	}
}

func TestImportDifyYAML_RedactsStaticSensitiveHTTPHeadersAndCapsRecursion(t *testing.T) {
	const leakedBearer = "Bearer sk-live-hardcoded-secret-999"
	const leakedAPIKey = "ak-hardcoded-secret-888"

	doc := `version: "0.7.0"
kind: app
app:
  name: HTTP Header Redaction Flow
  mode: workflow
workflow:
  graph:
    nodes:
      - id: s1
        data: { type: start, title: Start }
      - id: h1
        data:
          type: http-request
          title: External API
          method: POST
          url: https://api.example.com/v1/items
          headers: |-
            Authorization: ` + leakedBearer + `
            X-API-Key: ` + leakedAPIKey + `
            X-Template-Auth: Bearer {{#s1.token#}}
            X-Trace-ID: trace-1
            Content-Type: application/json
      - id: e1
        data: { type: end, title: End }
    edges:
      - { id: ed1, source: s1, target: h1 }
      - { id: ed2, source: h1, target: e1 }
`
	res, err := ImportDifyYAML([]byte(doc))
	if err != nil {
		t.Fatalf("ImportDifyYAML failed: %v", err)
	}
	rawGraph, _ := json.Marshal(res.Graph)
	if strings.Contains(string(rawGraph), leakedBearer) || strings.Contains(string(rawGraph), leakedAPIKey) {
		t.Fatalf("hardcoded sensitive HTTP headers leaked into imported DAG: %s", rawGraph)
	}
	if !strings.Contains(string(rawGraph), "X-Trace-ID") || !strings.Contains(string(rawGraph), "X-Template-Auth") {
		t.Fatalf("expected safe and templated headers to be preserved: %s", rawGraph)
	}
	if len(res.MissingCredentials) != 2 {
		t.Fatalf("expected 2 redacted header missing credentials, got %+v", res.MissingCredentials)
	}

	// Verify convertDifyValueRecursive caps recursion depth cleanly without stack overflow.
	var deep any = "{{#s1.x#}}"
	for i := 0; i < 64; i++ {
		deep = map[string]any{"nested": deep}
	}
	out := convertDifyValueRecursive(deep)
	if out == nil {
		t.Fatal("expected non-nil result from capped recursive conversion")
	}
}
