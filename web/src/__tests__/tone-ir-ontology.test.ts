import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import { ApiError } from "../lib/http.ts";
import { validateToneIRProps, type ToneIRNode } from "../shell/tone-ir.ts";
import { ontologyApi } from "../api/ontology.ts";
import {
  buildSafeApprovalUri,
  buildToneActionParams,
  classifyToneActionOutcome,
  collectToneIROntologyQuerySpecs,
  collectToneIROntologyUris,
  extractNodeActionUri,
  extractNodeOntologyUri,
  localizeToneRuntimeError,
  parseActionUri,
  parseOntologyUri,
  resolveBoundDataGridRows,
  resolveBoundPropertyItems,
  runBoundOntologyAction,
} from "../shell/tone-ir-ontology.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Tone IR Ontology & Action Binding helpers (tone-ir-ontology.ts)", () => {
  it("parses and extracts canonical ontology:// and action:// URIs across binding, action, and props", () => {
    assert.deepEqual(parseOntologyUri("ontology://trade/sales_order"), {
      uri: "ontology://trade/sales_order",
      namespace: "trade",
      objectType: "sales_order",
    });
    assert.equal(parseOntologyUri("ontology://BAD/order"), null);
    assert.equal(parseOntologyUri("https://example.com"), null);

    assert.deepEqual(parseActionUri("action://trade/request_special_discount"), {
      uri: "action://trade/request_special_discount",
      namespace: "trade",
      actionType: "request_special_discount",
    });
    assert.equal(parseActionUri("action://trade/a/b"), null);

    const gridNode: ToneIRNode = {
      id: "orders-grid",
      type: "DataGridBlock",
      binding: { source: "ontology://trade/sales_order" },
    };
    const btnNode: ToneIRNode = {
      id: "discount-btn",
      type: "ApprovalActionCard",
      action: { target: "action://trade/request_special_discount", params: { order_id: "ord-1" } },
      parameters: [{ name: "discount_pct", value: 20 }],
    };
    const rootNode: ToneIRNode = {
      id: "page",
      type: "AppPage",
      children: [gridNode, btnNode],
    };

    assert.equal(extractNodeOntologyUri(gridNode)?.objectType, "sales_order");
    assert.equal(extractNodeActionUri(btnNode)?.actionType, "request_special_discount");
    assert.equal(collectToneIROntologyUris([rootNode]).length, 1);
    assert.deepEqual(buildToneActionParams(btnNode), {
      discount_pct: 20,
      order_id: "ord-1",
    });
  });

  it("maps live ontology records into DataGrid rows and PropertyDrawer items respecting PSP masks", () => {
    const gridNode: ToneIRNode = {
      type: "DataGridBlock",
      columns: [
        { property: "order_no", label: "Order" },
        { property: "amount", label: "Amount" },
        { property: "cost_price", label: "Cost" },
      ],
    };
    const records = [
      {
        id: "ord-1",
        properties: { order_no: "SO-1001", amount: 52000, cost_price: 30000 },
        masked_properties: ["cost_price"],
      },
    ];
    assert.deepEqual(resolveBoundDataGridRows(gridNode, records), [["SO-1001", 52000, "••••"]]);

    const propItems = resolveBoundPropertyItems(records[0], ["cost_price"]);
    const costEntry = propItems.find((p) => p.field_key === "cost_price");
    assert.equal(costEntry?.value, "••••");
  });

  it("handles HITL pending_approval, dry_run, succeeded, and human-safe error states without leaking raw errors", async () => {
    const actionUri = parseActionUri("action://trade/request_special_discount")!;

    const pendingState = await runBoundOntologyAction(
      async () => ({
        status: "pending_approval",
        approval_id: "apr-777",
        message: "Discount > 15% needs VP approval",
      }),
      actionUri,
      { discount_pct: 22 },
      { spaceSlug: "sales", isZh: true },
    );
    assert.equal(pendingState.status, "pending_approval");
    assert.equal(pendingState.approvalId, "apr-777");
    assert.match(pendingState.message ?? "", /人工审批/);

    const okState = classifyToneActionOutcome({ status: "succeeded", effects_applied: 2 }, false);
    assert.equal(okState.status, "succeeded");
    assert.match(okState.message ?? "", /executed/i);

    const errState = await runBoundOntologyAction(
      async () => {
        throw new ApiError(
          403,
          "internal pg rls policy violation secret_col",
          undefined,
          "FORBIDDEN",
        );
      },
      actionUri,
      {},
      { spaceSlug: "sales", isZh: false },
    );
    assert.equal(errState.status, "error");
    assert.equal(errState.message?.includes("secret_col"), false);
    assert.match(errState.message ?? "", /permission/i);

    const zh422 = localizeToneRuntimeError(new ApiError(422, "raw expr failure"), true);
    assert.equal(zh422.message.includes("raw expr failure"), false);
    assert.match(zh422.message, /业务校验/);

    // Rejects prototype-pollution keys in buildToneActionParams
    const hostileActionParams = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok"}',
    ) as Record<string, unknown>;
    const sanitized = buildToneActionParams({
      type: "ApprovalActionCard",
      action: { target: "action://trade/test", params: hostileActionParams },
      parameters: [{ name: "__proto__", value: { polluted: true } }],
    });
    assert.equal(Object.hasOwn(sanitized, "__proto__"), false);
    assert.equal(Object.hasOwn(sanitized, "constructor"), false);
    assert.equal(Object.hasOwn(sanitized, "prototype"), false);
    assert.equal(sanitized.safe, "ok");
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);

    // Sanitizes approval navigation URIs against traversal & query injection
    assert.equal(buildSafeApprovalUri("sales", "apr-42"), "fdb://sales/approvals/approval/apr-42");
    assert.equal(buildSafeApprovalUri("sales", "../../admin"), "#/approvals");
    assert.equal(buildSafeApprovalUri("sales", "apr-1?evil=1"), "#/approvals");
    assert.equal(
      buildSafeApprovalUri("bad/space", "apr-42"),
      "fdb://org/approvals/approval/apr-42",
    );
    assert.equal(buildSafeApprovalUri("sales", ""), "#/approvals");
  });
});

describe("L1ToneBlockView ontology:// and action:// SSR rendering", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders ontology-bound DataGridBlock and action-bound ApprovalActionCard / RunAgentButton", async () => {
    const { L1ToneBlockView } = (await vite.ssrLoadModule("/src/shell/L1ToneBlockView.tsx")) as {
      L1ToneBlockView: React.ComponentType<{
        doc: NonNullable<ReturnType<typeof validateToneIRProps>["doc"]>;
        title?: string;
        locale?: string;
        spaceSlug?: string;
      }>;
    };

    const validated = validateToneIRProps({
      schema_version: "tone.blocks/v1",
      title: "Trade Deal Desk",
      root: {
        id: "deal-page",
        type: "AppPage",
        title: "Active Deals",
        children: [
          {
            id: "orders-table",
            type: "DataGridBlock",
            title: "Orders",
            binding: { ontology_uri: "ontology://trade/sales_order" },
            columns: ["Order", "Status"],
            rows: [["SO-1001", "Open"]],
          },
          {
            id: "discount-card",
            type: "ApprovalActionCard",
            title: "Request Special Discount",
            riskLevel: "high",
            action: { action_uri: "action://trade/request_special_discount" },
            parameters: [{ name: "discount_pct", label: "Discount", value: "20%" }],
          },
          {
            id: "run-sync-btn",
            type: "RunAgentButton",
            title: "Run Margin Audit",
            action: { target: "action://trade/audit_margin" },
          },
        ],
      },
    });
    assert.equal(validated.ok, true, validated.error);

    const html = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: validated.doc!,
        locale: "en",
        spaceSlug: "sales",
      }),
    );
    assert.match(html, /data-ontology-uri="ontology:\/\/trade\/sales_order"/);
    assert.match(html, /data-action-uri="action:\/\/trade\/request_special_discount"/);
    assert.match(html, /data-action-uri="action:\/\/trade\/audit_margin"/);
    assert.match(html, /Execute Action/);
  });

  it("collects MetricStrip aggregate specs and posts them via POST /api/v1/ontology/batch-query", async () => {
    const specs = collectToneIROntologyQuerySpecs([
      {
        id: "page",
        type: "AppPage",
        children: [
          {
            id: "kpi",
            type: "MetricStrip",
            binding: { ontology_uri: "ontology://trade/sales_order" },
            items: [
              { label: "Total Amount", field_key: "amount", aggregate: "sum" },
              { label: "Order Count", field_key: "id", aggregate: "count" },
            ],
          },
        ],
      },
    ]);
    assert.equal(specs.length, 1);
    assert.deepEqual(specs[0]?.aggregates, [
      { alias: "sum:amount", op: "sum", property: "amount" },
      { alias: "count:id", op: "count", property: "id" },
    ]);

    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          results: [
            {
              key: "ontology://trade/sales_order",
              result: {
                items: [{ id: "so-1", properties: { amount: 1200 } }],
                total: 1,
                aggregates: { "sum:amount": 98500, "count:id": 42 },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const res = await ontologyApi.batchQueryObjects({
        space_slug: "sales",
        queries: [
          {
            key: "ontology://trade/sales_order",
            namespace: "trade",
            object_type: "sales_order",
            aggregates: [...specs[0]!.aggregates],
          },
        ],
      });
      assert.equal(capturedUrl, "/api/v1/ontology/batch-query");
      assert.match(capturedBody, /"sum:amount"/);
      assert.equal(res.results[0]?.result?.aggregates?.["sum:amount"], 98500);
      assert.equal(res.results[0]?.result?.aggregates?.["count:id"], 42);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
