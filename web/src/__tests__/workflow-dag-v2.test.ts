import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const DAG_DIR = path.join(WEB_ROOT, "src/components/workflows/dag");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Workflow v2 DAG compat, SSR safety, API contract & module LOC budget", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("enforces every file under web/src/components/workflows/dag/ stays <= 550 LOC", () => {
    const entries = fs.readdirSync(DAG_DIR, { withFileTypes: true }).filter((e) => e.isFile());
    assert.ok(entries.length >= 6, "Expected Workflow v2 DAG suite files");
    const offenders: string[] = [];
    for (const entry of entries) {
      const content = fs.readFileSync(path.join(DAG_DIR, entry.name), "utf8");
      const loc = content.endsWith("\n")
        ? content.split("\n").length - 1
        : content.split("\n").length;
      if (loc > 550) {
        offenders.push(`${entry.name}: ${loc} LOC (max 550)`);
      }
    }
    assert.deepEqual(offenders, [], `DAG files exceeded 550 LOC limit:\n${offenders.join("\n")}`);
  });

  it("compiles v1 linear steps[] to v2 WorkflowGraph faithfully across all 5 condition.on_false modes", async () => {
    const dagCompat = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/dag-compat.ts",
    )) as typeof import("../components/workflows/dag/dag-compat.ts");

    const graph = dagCompat.compileStepsToGraph({
      trigger_type: "event",
      trigger_config: { event_type: "table.record.created" },
      steps: [
        {
          id: "cond_skip",
          name: "Skip Next",
          type: "condition",
          config: {
            left: "{{trigger.amount}}",
            operator: "gt",
            right: "100",
            on_false: "skip_next",
          },
        },
        {
          id: "step_a",
          name: "Step A",
          type: "http_webhook",
          config: { url: "https://example.com/hook", method: "POST" },
          max_retries: 2,
          retry_backoff_ms: 500,
        },
        {
          id: "cond_jump",
          name: "Jump Forward",
          type: "condition",
          config: {
            left: "{{steps.step_a.status_code}}",
            operator: "equals",
            right: "200",
            on_false: "jump",
            jump_to_step_id: "step_final",
          },
        },
        {
          id: "cond_continue",
          name: "Continue",
          type: "condition",
          config: { left: "{{trigger.flag}}", operator: "exists", on_false: "continue" },
        },
        {
          id: "step_final",
          name: "Notify",
          type: "notify",
          config: { channel: "default", title: "Done", message: "ok" },
        },
      ],
    });

    assert.equal(graph.schema_version, 2);
    assert.equal(graph.nodes.length, 6);
    assert.equal(graph.nodes[0].id, dagCompat.TRIGGER_NODE_ID);
    assert.equal(graph.nodes[0].type, "trigger");

    const httpNode = graph.nodes.find((n) => n.id === "step_a");
    assert.deepEqual(httpNode?.retry, { max_retries: 2, backoff_ms: 500 });

    // skip_next: cond_skip false -> cond_jump (steps[2])
    assert.ok(
      graph.edges.some(
        (e) => e.source === "cond_skip" && e.source_handle === "false" && e.target === "cond_jump",
      ),
    );
    // jump: cond_jump false -> step_final
    assert.ok(
      graph.edges.some(
        (e) => e.source === "cond_jump" && e.source_handle === "false" && e.target === "step_final",
      ),
    );
    // continue: cond_continue both true and false -> step_final
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "cond_continue" && e.source_handle === "true" && e.target === "step_final",
      ),
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "cond_continue" && e.source_handle === "false" && e.target === "step_final",
      ),
    );

    const extracted = dagCompat.extractLinearStepsFromGraph(graph);
    assert.equal(extracted.length, 5);
    assert.equal(extracted[0].id, "cond_skip");
    assert.equal(extracted[1].max_retries, 2);
  });

  it("detects cycles accurately while allowing diamond parallel Fork/Join topologies", async () => {
    const dagCompat = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/dag-compat.ts",
    )) as typeof import("../components/workflows/dag/dag-compat.ts");

    const diamondEdges = [
      { id: "e1", source: "__trigger__", target: "fork_a" },
      { id: "e2", source: "__trigger__", target: "fork_b" },
      { id: "e3", source: "fork_a", target: "merge_1" },
      { id: "e4", source: "fork_b", target: "merge_1" },
    ];

    assert.equal(dagCompat.wouldCreateCycle(diamondEdges, "fork_a", "fork_a"), true);
    assert.equal(dagCompat.wouldCreateCycle(diamondEdges, "merge_1", "__trigger__"), true);
    assert.equal(dagCompat.wouldCreateCycle(diamondEdges, "merge_1", "fork_a"), true);
    assert.equal(dagCompat.wouldCreateCycle(diamondEdges, "merge_1", "end_1"), false);
  });

  it("computes dynamic switch/classify/error handles and http upstream variables (body + response_body)", async () => {
    const dagCompat = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/dag-compat.ts",
    )) as typeof import("../components/workflows/dag/dag-compat.ts");

    const swHandles = dagCompat.getNodeSourceHandles({
      id: "sw_1",
      name: "Router",
      type: "switch",
      position: { x: 0, y: 0 },
      config: {
        cases: [
          { id: "vip", label: "VIP" },
          { id: "std", label: "Standard" },
        ],
      },
      on_error: "error_branch",
    });
    assert.deepEqual(
      swHandles.map((h) => h.id),
      ["case_vip", "case_std", "default", "error"],
    );

    const endHandles = dagCompat.getNodeSourceHandles({
      id: "end_1",
      name: "End",
      type: "end",
      position: { x: 0, y: 0 },
      config: {},
    });
    assert.deepEqual(endHandles, []);

    const vars = dagCompat.buildDagUpstreamVariables(
      {
        schema_version: 2,
        nodes: [
          {
            id: "__trigger__",
            name: "Trigger",
            type: "trigger",
            position: { x: 0, y: 0 },
            config: {},
          },
          {
            id: "req_1",
            name: "API Call",
            type: "http_request",
            position: { x: 200, y: 0 },
            config: {},
          },
          {
            id: "notify_1",
            name: "Notify",
            type: "notify",
            position: { x: 400, y: 0 },
            config: {},
          },
        ],
        edges: [
          { id: "e1", source: "__trigger__", target: "req_1" },
          { id: "e2", source: "req_1", target: "notify_1" },
        ],
      },
      "notify_1",
      "manual",
      {},
      [],
      { title: "Hello" },
    );
    const tokens = vars.map((v) => v.token);
    assert.ok(tokens.includes("{{nodes.req_1.body}}"));
    assert.ok(tokens.includes("{{nodes.req_1.response_body}}"));
    assert.ok(tokens.includes("{{nodes.req_1.headers}}"));
    assert.ok(tokens.includes("{{nodes.req_1.status_code}}"));

    // Verify llm_chat, llm_classify, llm_extract, if_else upstream variable names match backend
    const aiVars = dagCompat.buildDagUpstreamVariables(
      {
        schema_version: 2,
        nodes: [
          {
            id: "__trigger__",
            name: "Trigger",
            type: "trigger",
            position: { x: 0, y: 0 },
            config: {},
          },
          { id: "chat_1", name: "Chat", type: "llm_chat", position: { x: 100, y: 0 }, config: {} },
          {
            id: "cls_1",
            name: "Classify",
            type: "llm_classify",
            position: { x: 200, y: 0 },
            config: {},
          },
          {
            id: "ext_1",
            name: "Extract",
            type: "llm_extract",
            position: { x: 300, y: 0 },
            config: {},
          },
          { id: "cond_1", name: "IfElse", type: "if_else", position: { x: 400, y: 0 }, config: {} },
          { id: "end_1", name: "End", type: "end", position: { x: 500, y: 0 }, config: {} },
        ],
        edges: [
          { id: "e1", source: "__trigger__", target: "chat_1" },
          { id: "e2", source: "chat_1", target: "cls_1" },
          { id: "e3", source: "cls_1", target: "ext_1" },
          { id: "e4", source: "ext_1", target: "cond_1" },
          { id: "e5", source: "cond_1", target: "end_1" },
        ],
      },
      "end_1",
      "manual",
      {},
      [],
    );
    const aiTokens = aiVars.map((v) => v.token);
    assert.ok(aiTokens.includes("{{nodes.chat_1.text}}"));
    assert.ok(aiTokens.includes("{{nodes.chat_1.content}}"));
    assert.ok(aiTokens.includes("{{nodes.cls_1.category_id}}"));
    assert.ok(aiTokens.includes("{{nodes.cls_1.handle}}"));
    assert.ok(aiTokens.includes("{{nodes.ext_1.data}}"));
    assert.ok(aiTokens.includes("{{nodes.cond_1.matched}}"));
  });

  it("deduplicates builtin and remote native nodes (including if_else<->condition) and filters out trigger", async () => {
    const builtinMod = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/dag-builtin-catalog.ts",
    )) as typeof import("../components/workflows/dag/dag-builtin-catalog.ts");

    const merged = builtinMod.mergeNodeCatalog([
      { id: "trigger", type: "trigger", name: "Trigger", category: "control" },
      {
        id: "switch",
        type: "switch",
        name: "Switch",
        category: "control",
        input_schema: { type: "object" },
      },
      { id: "if_else", type: "if_else", name: "IF/ELSE", category: "control" },
      {
        id: "mcp_slack",
        type: "tool",
        tool_name: "mcp__slack__post",
        name: "Slack Post",
        category: "integration",
        ecosystem: "mcp",
      },
    ]);

    assert.equal(
      merged.some((m) => m.type === "trigger"),
      false,
    );
    assert.equal(merged.filter((m) => m.type === "switch").length, 1);
    assert.deepEqual(merged.find((m) => m.type === "switch")?.input_schema, { type: "object" });
    assert.equal(merged.filter((m) => m.type === "condition" || m.type === "if_else").length, 1);
    assert.equal(merged.filter((m) => m.tool_name === "mcp__slack__post").length, 1);
  });

  it("renders WorkflowDagFlowCanvas cleanly on Node SSR without ResizeObserver or DOMMatrix", async () => {
    const [{ I18nProvider }, { WorkflowDagFlowCanvas }, dagCompat] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/workflows/dag/WorkflowDagFlowCanvas.tsx") as Promise<
        typeof import("../components/workflows/dag/WorkflowDagFlowCanvas.tsx")
      >,
      vite.ssrLoadModule("/src/components/workflows/dag/dag-compat.ts") as Promise<
        typeof import("../components/workflows/dag/dag-compat.ts")
      >,
    ]);

    const draft = {
      name: "SSR Test Flow",
      description: "",
      trigger_type: "manual",
      trigger_config: {},
      schedule: { cron_expr: "0 9 * * 1-5", timezone: "Asia/Shanghai", workdays_only: true },
      run_as_service_principal: true,
      dedupe_window_seconds: 0,
      enabled: true,
      steps: [{ id: "n1", name: "Notify", type: "notify", config: { message: "hi" } }],
      schema_version: 2 as const,
    };
    const graph = dagCompat.compileStepsToGraph(draft);

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkflowDagFlowCanvas, {
          spaceSlug: "sales",
          draft,
          onChangeDraft: () => {},
          graph,
          onChangeGraph: () => {},
          eventCatalog: [],
          agents: [],
          channels: [],
          tables: [],
        }),
      ),
    );
    assert.match(html, /data-slot="workflow-dag-ssr-placeholder"/);
  });

  it("calls v2 node-catalog, partial-run, and workflow-credentials API endpoints accurately", async () => {
    const { apiWorkflowsStudio } = (await vite.ssrLoadModule(
      "/src/lib/api-workflows-studio.ts",
    )) as typeof import("../lib/api-workflows-studio.ts");

    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/node-catalog")) {
        return new Response(
          JSON.stringify({
            items: [{ id: "t1", type: "tool", name: "Search", category: "integration" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/partial-run")) {
        return new Response(
          JSON.stringify({ id: "run-p1", workflow_id: "wf-1", status: "succeeded", nodes: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/workflow-credentials") && !init?.method) {
        return new Response(
          JSON.stringify({ items: [{ id: "cred-1", name: "CRM Token", kind: "http_bearer" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/workflow-credentials") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ credential: { id: "cred-2", name: "Slack", kind: "http_bearer" } }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deleted: "cred-2" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const cat = await apiWorkflowsStudio.listWorkflowNodeCatalog("ops space");
    assert.equal(calls[0].url, "/api/v1/spaces/ops%20space/workflows/node-catalog");
    assert.equal(cat.length, 1);

    const run = await apiWorkflowsStudio.partialRunWorkflow("wf-1", {
      target_node_id: "node_2",
      pin_data: { node_1: { ok: true } },
    });
    assert.equal(calls[1].url, "/api/v1/workflows/wf-1/partial-run");
    assert.equal(calls[1].method, "POST");
    assert.equal(run.id, "run-p1");

    const creds = await apiWorkflowsStudio.listWorkflowCredentials("ops space");
    assert.equal(calls[2].url, "/api/v1/spaces/ops%20space/workflow-credentials");
    assert.equal(creds[0].id, "cred-1");

    const created = await apiWorkflowsStudio.createWorkflowCredential("ops space", {
      name: "Slack",
      kind: "http_bearer",
      secret: { token: "xoxb-secret" },
      allowed_domains: ["slack.com"],
    });
    assert.equal(calls[3].method, "POST");
    assert.equal(created.id, "cred-2");

    await apiWorkflowsStudio.deleteWorkflowCredential("cred-2");
    assert.equal(calls[4].url, "/api/v1/workflow-credentials/cred-2");
    assert.equal(calls[4].method, "DELETE");
  });

  it("wires Dify YAML import API contract and renders WorkflowImportWizard SSR-safely under 550 LOC", async () => {
    const wizardPath = path.join(DAG_DIR, "WorkflowImportWizard.tsx");
    const src = fs.readFileSync(wizardPath, "utf8");
    const loc = src.endsWith("\n") ? src.split("\n").length - 1 : src.split("\n").length;
    assert.ok(loc <= 550, `WorkflowImportWizard.tsx LOC ${loc} > 550`);
    assert.ok(src.includes("isImeComposing"), "WorkflowImportWizard must include P1-11 IME guard");
    assert.ok(src.includes("formatHumanError"), "WorkflowImportWizard must use formatHumanError");

    const { apiWorkflowsStudio } = (await vite.ssrLoadModule(
      "/src/lib/api-workflows-studio.ts",
    )) as typeof import("../lib/api-workflows-studio.ts");

    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return new Response(
        JSON.stringify({
          dry_run: true,
          result: {
            dsl_version: "0.7.0",
            workflow_name: "Imported Dify Flow",
            description: "",
            trigger_type: "manual",
            trigger_config: {},
            graph: { schema_version: 2, nodes: [], edges: [] },
            mapped_nodes: 4,
            total_nodes: 5,
            coverage_percent: 80,
            missing_credentials: [],
            missing_knowledge_bases: [{ node_id: "kb1", node_name: "KB", reason: "rebind" }],
            unsupported_nodes: [],
            warnings: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const resp = await apiWorkflowsStudio.importDifyWorkflow("ops space", {
      yaml: "version: '0.7.0'",
      dry_run: true,
    });
    assert.equal(capturedUrl, "/api/v1/spaces/ops%20space/workflows/import/dify");
    assert.ok(capturedBody.includes('"dry_run":true'));
    assert.equal(resp.result.mapped_nodes, 4);
    assert.equal(resp.result.coverage_percent, 80);

    const { I18nProvider } = (await vite.ssrLoadModule("/src/lib/i18n.tsx")) as {
      I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
    };
    const { WorkflowImportWizard } = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/WorkflowImportWizard.tsx",
    )) as typeof import("../components/workflows/dag/WorkflowImportWizard.tsx");

    const closedHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkflowImportWizard, {
          open: false,
          onOpenChange: () => {},
          spaceSlug: "ops",
          onImported: () => {},
        }),
      ),
    );
    assert.equal(typeof closedHtml, "string");
  });

  it("wires n8n JSON import + OpenAPI preview API contracts and renders WorkflowMcpPublishControl SSR-safely", async () => {
    const mcpCtrlPath = path.join(DAG_DIR, "WorkflowMcpPublishControl.tsx");
    const src = fs.readFileSync(mcpCtrlPath, "utf8");
    const loc = src.endsWith("\n") ? src.split("\n").length - 1 : src.split("\n").length;
    assert.ok(loc <= 550, `WorkflowMcpPublishControl.tsx LOC ${loc} > 550`);
    assert.ok(
      src.includes("isImeComposing"),
      "WorkflowMcpPublishControl must include P1-11 IME guard",
    );
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(src),
      false,
      "WorkflowMcpPublishControl must not hardcode hex colors",
    );

    const { apiWorkflowsStudio } = (await vite.ssrLoadModule(
      "/src/lib/api-workflows-studio.ts",
    )) as typeof import("../lib/api-workflows-studio.ts");

    const calls: Array<{ url: string; method: string; body: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        method: init?.method || "GET",
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (url.includes("/import/n8n")) {
        return new Response(
          JSON.stringify({
            dry_run: true,
            result: {
              workflow_name: "Lead Sync",
              description: "Imported from n8n",
              trigger_type: "webhook",
              trigger_config: {},
              graph: { schema_version: 2, nodes: [], edges: [] },
              mapped_nodes: 3,
              total_nodes: 4,
              missing_credentials: [{ node_name: "CRM", credential_type: "oAuth2Api" }],
              unsupported_nodes: [
                { node_name: "Agent", n8n_type: "@n8n/n8n-nodes-langchain.agent" },
              ],
              warnings: ["LangChain ai_* connection degraded"],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          title: "CRM API",
          version: "1.0.0",
          base_url: "https://api.example.com",
          operations: [
            {
              operation_id: "listCustomers",
              tool_name: "crm__list_customers",
              method: "GET",
              path_template: "/customers",
              base_url: "https://api.example.com",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const n8nResp = await apiWorkflowsStudio.importN8nWorkflow("ops", {
      json: '{"name":"Lead Sync","nodes":[],"connections":{}}',
      dry_run: true,
    });
    assert.equal(calls[0].url, "/api/v1/spaces/ops/workflows/import/n8n");
    assert.equal(n8nResp.result.mapped_nodes, 3);

    const oapiResp = await apiWorkflowsStudio.previewOpenAPISpec("ops", {
      spec: "openapi: 3.0.3",
      slug_prefix: "crm",
    });
    assert.equal(calls[1].url, "/api/v1/spaces/ops/workflows/openapi/preview");
    assert.equal(oapiResp.operations.length, 1);

    const { I18nProvider } = (await vite.ssrLoadModule("/src/lib/i18n.tsx")) as {
      I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
    };
    const { WorkflowMcpPublishControl } = (await vite.ssrLoadModule(
      "/src/components/workflows/dag/WorkflowMcpPublishControl.tsx",
    )) as typeof import("../components/workflows/dag/WorkflowMcpPublishControl.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkflowMcpPublishControl, {
          spaceSlug: "ops",
          draft: {
            id: "11111111-2222-3333-4444-555555555555",
            name: "Invoice Triage",
            description: "",
            trigger_type: "manual",
            trigger_config: {},
            schedule: {
              cron_expr: "0 9 * * 1-5",
              timezone: "Asia/Shanghai",
              workdays_only: true,
            },
            run_as_service_principal: true,
            dedupe_window_seconds: 0,
            enabled: true,
            steps: [],
            published_as_tool: true,
            tool_schema: { type: "object", properties: { query: { type: "string" } } },
          },
          onChangeDraft: () => {},
        }),
      ),
    );
    assert.ok(html.includes("workflow-mcp-publish-control"));
    assert.ok(html.includes("wf__ops__invoice_triage"));
  });
});
