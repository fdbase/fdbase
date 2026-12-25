package workflows

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestConvertN8nExpression(t *testing.T) {
	nameToID := map[string]string{
		"Fetch Order": "node_fetch",
		"NodeA":       "node_a",
	}
	cases := []struct {
		name        string
		in          string
		want        string
		wantComplex bool
	}{
		{"plain literal", "hello world", "hello world", false},
		{"simple json path", "={{ $json.foo.bar }}", "{{trigger.foo.bar}}", false},
		{"bracket json path", `={{ $json["order"]["id"] }}`, "{{trigger.order.id}}", false},
		{"node item ref", "={{ $('NodeA').item.json.x }}", "{{nodes.node_a.x}}", false},
		{"node first ref with space", `={{ $("Fetch Order").first().json.total }}`, "{{nodes.node_fetch.total}}", false},
		{"legacy $node ref", `={{ $node["NodeA"].json.status }}`, "{{nodes.node_a.status}}", false},
		{"mixed text template", "=Order {{ $json.id }} by {{ $('NodeA').item.json.user }}", "Order {{trigger.id}} by {{nodes.node_a.user}}", false},
		{"complex js arrow preserved", "={{ $json.items.filter(x => x.price > 10).map(x => x.id) }}", "={{ $json.items.filter(x => x.price > 10).map(x => x.id) }}", true},
		{"complex luxon expr preserved", "={{ $now.plus({ days: 3 }).toISO() }}", "={{ $now.plus({ days: 3 }).toISO() }}", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, complexFlag := ConvertN8nExpression(tc.in, nameToID)
			if got != tc.want || complexFlag != tc.wantComplex {
				t.Fatalf("ConvertN8nExpression(%q) = (%q, %v), want (%q, %v)", tc.in, got, complexFlag, tc.want, tc.wantComplex)
			}
		})
	}
}

func TestImportN8nWorkflow_CoreNodesPinDataAndCycleFolding(t *testing.T) {
	payload := `{
		"name": "Order Fulfillment Pipeline",
		"nodes": [
			{
				"id": "n_trig",
				"name": "Webhook Trigger",
				"type": "n8n-nodes-base.webhook",
				"position": [100, 200],
				"parameters": {"httpMethod": "POST", "path": "orders/in"}
			},
			{
				"id": "n_set",
				"name": "Normalize Fields",
				"type": "n8n-nodes-base.set",
				"position": [320, 200],
				"parameters": {
					"assignments": {
						"assignments": [
							{"name": "customer", "value": "={{ $json.customer.name }}"},
							{"name": "complex_calc", "value": "={{ $json.items.map(i => i.qty).join(',') }}"}
						]
					}
				}
			},
			{
				"id": "n_if",
				"name": "High Value Check",
				"type": "n8n-nodes-base.if",
				"position": [540, 200],
				"parameters": {
					"conditions": {
						"combinator": "and",
						"conditions": [
							{
								"leftValue": "={{ $('Normalize Fields').item.json.amount }}",
								"rightValue": 1000,
								"operator": {"operation": "gt"}
							}
						]
					}
				}
			},
			{
				"id": "n_http",
				"name": "Notify ERP",
				"type": "n8n-nodes-base.httpRequest",
				"position": [780, 120],
				"retryOnFail": true,
				"maxTries": 4,
				"waitBetweenTries": 1500,
				"onError": "continueErrorOutput",
				"credentials": {
					"httpBearerAuth": {"id": "cred_1", "name": "ERP Bearer"}
				},
				"parameters": {
					"method": "POST",
					"url": "https://erp.example.com/hooks/order",
					"headerParameters": {
						"parameters": [
							{"name": "Authorization", "value": "Bearer hardcoded-secret-token"},
							{"name": "X-Tenant", "value": "={{ $json.tenant }}"}
						]
					},
					"jsonBody": "{\"customer\":\"={{ $('Normalize Fields').item.json.customer }}\"}"
				}
			},
			{
				"id": "n_batch",
				"name": "Split Items",
				"type": "n8n-nodes-base.splitInBatches",
				"position": [780, 320],
				"parameters": {"batchSize": 10}
			},
			{
				"id": "n_code",
				"name": "Transform Item",
				"type": "n8n-nodes-base.code",
				"position": [1020, 320],
				"parameters": {"language": "javaScript", "jsCode": "return $input.all();"}
			},
			{
				"id": "n_wait",
				"name": "Wait Callback",
				"type": "n8n-nodes-base.wait",
				"position": [1020, 120],
				"parameters": {"resume": "webhook"}
			},
			{
				"id": "n_end",
				"name": "Respond OK",
				"type": "n8n-nodes-base.respondToWebhook",
				"position": [1260, 120],
				"parameters": {"respondWith": "json", "responseBody": "{\"ok\":true}"}
			},
			{
				"id": "n_note",
				"name": "Sticky Note",
				"type": "n8n-nodes-base.stickyNote",
				"position": [0, 0],
				"parameters": {"content": "documentation only"}
			}
		],
		"connections": {
			"Webhook Trigger": {"main": [[{"node": "Normalize Fields", "type": "main", "index": 0}]]},
			"Normalize Fields": {"main": [[{"node": "High Value Check", "type": "main", "index": 0}]]},
			"High Value Check": {
				"main": [
					[{"node": "Notify ERP", "type": "main", "index": 0}],
					[{"node": "Split Items", "type": "main", "index": 0}]
				]
			},
			"Notify ERP": {"main": [[{"node": "Wait Callback", "type": "main", "index": 0}]]},
			"Wait Callback": {"main": [[{"node": "Respond OK", "type": "main", "index": 0}]]},
			"Split Items": {
				"main": [
					[{"node": "Respond OK", "type": "main", "index": 0}],
					[{"node": "Transform Item", "type": "main", "index": 0}]
				]
			},
			"Transform Item": {
				"main": [[{"node": "Split Items", "type": "main", "index": 0}]]
			}
		},
		"pinData": {
			"Webhook Trigger": [{"json": {"customer": {"name": "Acme"}, "amount": 2500}}]
		},
		"settings": {
			"errorWorkflow": "wf-err-99"
		}
	}`

	res, err := ImportN8nWorkflow([]byte(payload))
	if err != nil {
		t.Fatalf("ImportN8nWorkflow failed: %v", err)
	}
	if res.WorkflowName != "Order Fulfillment Pipeline" {
		t.Fatalf("unexpected workflow name: %q", res.WorkflowName)
	}
	if res.TriggerType != TriggerWebhook {
		t.Fatalf("expected trigger_type=webhook, got %q", res.TriggerType)
	}
	if res.TotalNodes != 8 || res.MappedNodes != 8 {
		t.Fatalf("expected 8/8 mapped executable nodes (stickyNote skipped), got %d/%d", res.MappedNodes, res.TotalNodes)
	}
	if err := ValidateWorkflowGraph(res.Graph); err != nil {
		t.Fatalf("imported graph failed ValidateWorkflowGraph: %v", err)
	}

	nodeByID := map[string]WorkflowNode{}
	for _, n := range res.Graph.Nodes {
		nodeByID[n.ID] = n
	}

	// Verify PinData migrated to trigger node.
	if len(nodeByID["n_trig"].PinData) == 0 || !strings.Contains(string(nodeByID["n_trig"].PinData), "Acme") {
		t.Fatalf("expected pinData migrated to n_trig, got %s", nodeByID["n_trig"].PinData)
	}
	// Verify HTTP node stripped hardcoded Authorization header and kept retry/error policy.
	httpNode := nodeByID["n_http"]
	if httpNode.Type != NodeTypeHTTPRequest || httpNode.Retry == nil || httpNode.Retry.MaxRetries != 3 {
		t.Fatalf("unexpected http node retry/type: %+v", httpNode)
	}
	if httpNode.ErrorPolicy == nil || httpNode.ErrorPolicy.Strategy != ErrorStrategyRouteErrorEdge {
		t.Fatalf("expected route_error_edge error policy on n_http, got %+v", httpNode.ErrorPolicy)
	}
	if strings.Contains(string(httpNode.Config), "hardcoded-secret-token") {
		t.Fatalf("hardcoded Authorization secret leaked into config: %s", httpNode.Config)
	}
	if len(res.MissingCredentials) < 2 {
		t.Fatalf("expected missing credentials for httpBearerAuth + stripped Authorization header, got %+v", res.MissingCredentials)
	}
	// Verify wait_webhook mapping.
	if nodeByID["n_wait"].Type != NodeTypeWaitWebhook {
		t.Fatalf("expected n_wait to map to wait_webhook, got %q", nodeByID["n_wait"].Type)
	}
	// Verify splitInBatches mapped to iteration and cycle back-edge was folded with warning.
	if nodeByID["n_batch"].Type != NodeTypeIteration {
		t.Fatalf("expected n_batch to map to iteration, got %q", nodeByID["n_batch"].Type)
	}
	foundCycleWarn, foundComplexWarn := false, false
	for _, w := range res.Warnings {
		if strings.Contains(w, "splitInBatches") && strings.Contains(w, "back-edge") {
			foundCycleWarn = true
		}
		if strings.Contains(w, "complex n8n JS expression") {
			foundComplexWarn = true
		}
	}
	if !foundCycleWarn || !foundComplexWarn {
		t.Fatalf("expected cycle fold and complex expression warnings, got %+v", res.Warnings)
	}
}

func TestImportN8nWorkflow_LangChainInterceptionAndCommunityNodes(t *testing.T) {
	payload := `{
		"name": "AI & Community Flow",
		"nodes": [
			{"id": "t1", "name": "Start", "type": "n8n-nodes-base.manualTrigger", "position": [0, 0], "parameters": {}},
			{"id": "comm1", "name": "Firecrawl Scrape", "type": "n8n-nodes-firecrawl.firecrawl", "position": [240, 0], "parameters": {"url": "={{ $json.target }}"}},
			{"id": "sul1", "name": "Slack Send", "type": "n8n-nodes-base.slack", "position": [480, 0], "parameters": {"channel": "#ops"}},
			{"id": "lc_agent", "name": "AI Agent", "type": "@n8n/n8n-nodes-langchain.agent", "position": [720, 0], "parameters": {}},
			{"id": "lc_llm", "name": "OpenAI Chat", "type": "@n8n/n8n-nodes-langchain.lmChatOpenAi", "position": [720, 200], "parameters": {}}
		],
		"connections": {
			"Start": {"main": [[{"node": "Firecrawl Scrape", "type": "main", "index": 0}]]},
			"Firecrawl Scrape": {"main": [[{"node": "Slack Send", "type": "main", "index": 0}]]},
			"Slack Send": {"main": [[{"node": "AI Agent", "type": "main", "index": 0}]]},
			"OpenAI Chat": {"ai_languageModel": [[{"node": "AI Agent", "type": "ai_languageModel", "index": 0}]]}
		}
	}`

	res, err := ImportN8nWorkflow([]byte(payload))
	if err != nil {
		t.Fatalf("ImportN8nWorkflow failed: %v", err)
	}
	if res.TotalNodes != 5 || res.MappedNodes != 2 {
		t.Fatalf("expected 2/5 mapped (manualTrigger + community firecrawl), got %d/%d", res.MappedNodes, res.TotalNodes)
	}
	if len(res.UnsupportedNodes) != 3 {
		t.Fatalf("expected 3 unsupported nodes (SUL slack + 2 langchain), got %+v", res.UnsupportedNodes)
	}

	var foundLangChain, foundAIEdgeWarn bool
	for _, u := range res.UnsupportedNodes {
		if u.NodeID == "lc_agent" && u.IsLangChain && strings.Contains(u.Suggestion, "llm_chat") {
			foundLangChain = true
		}
	}
	for _, w := range res.Warnings {
		if strings.Contains(w, "ai_languageModel") {
			foundAIEdgeWarn = true
		}
	}
	if !foundLangChain || !foundAIEdgeWarn {
		t.Fatalf("expected LangChain interception & ai_* edge warning; unsupported=%+v warnings=%+v", res.UnsupportedNodes, res.Warnings)
	}

	// Verify community node got ecosystem="n8n_community" and active tool node; SUL slack is disabled.
	for _, n := range res.Graph.Nodes {
		if n.ID == "comm1" {
			var cfg map[string]any
			_ = json.Unmarshal(n.Config, &cfg)
			if n.Type != NodeTypeTool || n.Disabled || cfg["ecosystem"] != CredentialKindN8NCommunity {
				t.Fatalf("unexpected community node: %+v cfg=%+v", n, cfg)
			}
		}
		if n.ID == "sul1" && !n.Disabled {
			t.Fatalf("expected SUL n8n-nodes-base.slack to be degraded to disabled=true")
		}
		if n.ID == "lc_agent" && !n.Disabled {
			t.Fatalf("expected LangChain node to be disabled=true")
		}
	}
}

func TestImportN8nWorkflow_InputValidationAndSizeCap(t *testing.T) {
	if _, err := ImportN8nWorkflow(nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty payload expected ErrInvalidInput, got %v", err)
	}
	oversized := bytes.Repeat([]byte("a"), MaxN8nJSONBytes+1)
	if _, err := ImportN8nWorkflow(oversized); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized payload expected ErrInvalidInput, got %v", err)
	}
	if _, err := ImportN8nWorkflow([]byte(`{"name":"empty","nodes":[]}`)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("no nodes expected ErrInvalidInput, got %v", err)
	}
}
