import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import {
  ontologyApi,
  type ConnectorSourceItem,
  type ConnectorWritebackOutboxItem,
  type OntologySchemaSummary,
} from "../api/ontology.ts";
import {
  buildActionPayload,
  buildCliCommandsSnippet,
  buildMcpJsonSnippet,
  buildOsdkSnippet,
  coerceActionParamValue,
  pickLocalizedName,
  sensitivityMeta,
  writebackStatusMeta,
} from "../components/ontology/ontology-helpers.ts";
import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import { isNavAllowedByDataProfile, resolveProfilePreferredNav } from "../shell/profile-gating.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

const SAMPLE_SCHEMA: OntologySchemaSummary = {
  schemaVersion: "fdbase.ontology/v1",
  namespace: "trade",
  description: "Foreign trade order and customer domain",
  objectTypes: [
    {
      id: "sales_order",
      displayName: { en: "Sales Order", "zh-CN": "销售订单" },
      description: "Governed commercial order",
      backing: { kind: "native_table", tableSlug: "sales_orders" },
      primaryKey: "order_no",
      titleProperty: "order_no",
      properties: [
        {
          key: "order_no",
          displayName: { en: "Order No", "zh-CN": "订单编号" },
          type: "text",
          required: true,
          unique: true,
        },
        {
          key: "amount_usd",
          displayName: { en: "Amount", "zh-CN": "订单金额" },
          type: "currency",
          sensitivity: "internal",
        },
        {
          key: "cost_price",
          displayName: { en: "Cost Price", "zh-CN": "成本价" },
          type: "currency",
          sensitivity: "confidential",
        },
      ],
      policies: {
        rowFilter: "principal.role == 'admin' || object.region in principal.attrs.regions",
        propertyMasks: [{ property: "cost_price", allowWhen: "principal.role == 'finance'" }],
      },
    },
    {
      id: "customer",
      displayName: { en: "Customer", "zh-CN": "客户档案" },
      backing: { kind: "external_projection", connector: "erp_mock", sourceTable: "erp_customers" },
      properties: [{ key: "customer_code", type: "text", required: true }],
    },
  ],
  linkTypes: [
    {
      id: "customer_orders",
      displayName: { en: "Customer Orders", "zh-CN": "客户订单" },
      from: "customer",
      to: "sales_order",
      cardinality: "one_to_many",
      join: { fromProperty: "customer_code", toProperty: "customer_code" },
    },
  ],
  actionTypes: [
    {
      id: "request_special_discount",
      displayName: { en: "Request Special Discount", "zh-CN": "申请特批折扣" },
      description: "Apply a commercial discount with conditional human approval",
      riskLevel: "high",
      parameters: [
        {
          name: "order_id",
          displayName: { en: "Order", "zh-CN": "订单" },
          type: "object_ref",
          required: true,
        },
        {
          name: "discount_pct",
          displayName: { en: "Discount (%)", "zh-CN": "折扣比例" },
          type: "percent",
          required: true,
        },
      ],
      validations: [{ expr: "params.discount_pct <= 35", message: "Discount cannot exceed 35%" }],
      hitl: { requireApprovalWhen: "params.discount_pct > 15", approverRoles: ["admin", "owner"] },
      effects: [
        { kind: "mutate_object", objectType: "sales_order" },
        { kind: "connector_writeback", connector: "erp_mock", operation: "update_order_discount" },
      ],
    },
  ],
};

const SAMPLE_CONNECTORS: ConnectorSourceItem[] = [
  {
    id: "conn-erp-1",
    slug: "erp_mock",
    name: "ERP Customer Sync",
    driver: "mock_erp",
    sync_mode: "incremental_cursor",
    status: "succeeded",
    source_table: "erp_customers",
    cursor_column: "updated_at",
    cursor_value: "2026-12-24T12:00:00Z",
    rows_projected: 420,
    supports_writeback: true,
  },
];

const SAMPLE_OUTBOX: ConnectorWritebackOutboxItem[] = [
  {
    id: "wb-1",
    connector_id: "conn-erp-1",
    operation: "update_order_discount",
    status: "dead_letter",
    attempt_count: 3,
    approval_id: "apr-99",
    last_error: "upstream timeout",
  },
];

describe("Ontology helpers & OSDK/MCP snippet builders", () => {
  it("picks localized display names and maps sensitivity/writeback metadata cleanly", () => {
    assert.equal(
      pickLocalizedName({ en: "Sales Order", "zh-CN": "销售订单" }, "sales_order", "zh-CN"),
      "销售订单",
    );
    assert.equal(
      pickLocalizedName({ en: "Sales Order", "zh-CN": "销售订单" }, "sales_order", "en"),
      "Sales Order",
    );
    assert.equal(pickLocalizedName(undefined, "sales_order", "en"), "sales_order");

    assert.equal(sensitivityMeta("confidential").tone, "destructive");
    assert.equal(sensitivityMeta("restricted").tone, "warning");
    assert.equal(sensitivityMeta("internal").tone, "info");
    assert.equal(sensitivityMeta("public").tone, "neutral");

    assert.equal(writebackStatusMeta("dead_letter").canRetry, true);
    assert.equal(writebackStatusMeta("failed").canRetry, true);
    assert.equal(writebackStatusMeta("succeeded").canRetry, false);
  });

  it("coerces typed action parameters and generates MCP / CLI / OSDK snippets", () => {
    const payload = buildActionPayload(
      [
        { name: "discount", type: "percent", required: true },
        { name: "qty", type: "integer" },
        { name: "urgent", type: "boolean" },
        { name: "tags", type: "string_list" },
        { name: "meta", type: "json" },
      ],
      {
        discount: "18.5",
        qty: "4",
        urgent: "true",
        tags: "vip, q4",
        meta: '{"region":"eu"}',
      },
    );
    assert.deepEqual(payload, {
      discount: 18.5,
      qty: 4,
      urgent: true,
      tags: ["vip", "q4"],
      meta: { region: "eu" },
    });
    assert.equal(coerceActionParamValue({ name: "x", type: "number", default: 10 }, ""), 10);

    const mcp = JSON.parse(
      buildMcpJsonSnippet({
        origin: "https://demo.fdbase.io/",
        spaceSlug: "sales",
        namespace: "trade",
      }),
    ) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    assert.equal(mcp.mcpServers["fdbase-trade"].url, "https://demo.fdbase.io/api/v1/mcp");
    assert.equal(mcp.mcpServers["fdbase-trade"].headers["X-FDBase-Space"], "sales");

    const cli = buildCliCommandsSnippet({ spaceSlug: "sales", namespace: "trade" });
    assert.match(cli, /fdbase ontology codegen \.\/ontology\.yaml --lang ts --out \.\/sdk\/trade/);
    assert.match(cli, /fdbase eval run/);

    assert.match(
      buildOsdkSnippet("ts", {
        spaceSlug: "sales",
        namespace: "trade",
        objectType: SAMPLE_SCHEMA.objectTypes[0],
        actionType: SAMPLE_SCHEMA.actionTypes?.[0],
      }),
      /pending_approval/,
    );
    assert.match(
      buildOsdkSnippet("python", {
        spaceSlug: "sales",
        namespace: "trade",
        objectType: SAMPLE_SCHEMA.objectTypes[0],
        actionType: SAMPLE_SCHEMA.actionTypes?.[0],
      }),
      /from fdbase_osdk\.trade import FDBaseClient/,
    );
    assert.match(
      buildOsdkSnippet("go", {
        spaceSlug: "sales",
        namespace: "trade",
        objectType: SAMPLE_SCHEMA.objectTypes[0],
        actionType: SAMPLE_SCHEMA.actionTypes?.[0],
      }),
      /IsPendingApproval/,
    );
  });
});

describe("Ontology REST API client contract (web/src/api/ontology.ts)", () => {
  const originalFetch = globalThis.fetch;

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("hits canonical Sub-B & Sub-C routes, normalizes effective_schema/staging_diff/cursor_state, and guards empty spaceSlug", async () => {
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const parsedBody =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      requests.push({ url, method, body: parsedBody });

      if (url === "/api/v1/ontology/spaces/sales/schemas") {
        return new Response(
          JSON.stringify({
            items: [{ namespace: "trade", version: 3, effective_schema: SAMPLE_SCHEMA }],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/namespaces/trade/objects/sales_order/query") {
        return new Response(
          JSON.stringify({
            items: [{ id: "ord-1", properties: { order_no: "SO-1001" } }],
            total: 1,
            osp_applied: true,
          }),
          { status: 200 },
        );
      }
      if (
        url ===
        "/api/v1/ontology/spaces/sales/namespaces/trade/actions/request_special_discount/execute"
      ) {
        return new Response(
          JSON.stringify({
            status: "pending_approval",
            approval_id: "apr-2026",
            execution_id: "exec-99",
            staging_diff: [
              {
                kind: "mutate_object",
                object_type: "sales_order",
                object_id: "ord-1",
                before: { discount_pct: 5 },
                after: { discount_pct: 25 },
              },
            ],
          }),
          { status: 202 },
        );
      }
      if (url.startsWith("/api/v1/connectors/sources/conn-erp-1/sync")) {
        return new Response(
          JSON.stringify({ id: "run-7", status: "succeeded", rows_upserted: 12 }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/v1/connectors/writebacks/wb-1/retry")) {
        return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
      }
      if (url.startsWith("/api/v1/connectors/writebacks")) {
        return new Response(JSON.stringify({ items: SAMPLE_OUTBOX }), { status: 200 });
      }
      if (url.startsWith("/api/v1/connectors/sources")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "conn-erp-1",
                slug: "erp_mock",
                name: "ERP Customer Sync",
                driver: "mock_erp",
                sync_mode: "incremental_cursor",
                status: "succeeded",
                cursor_state: { column: "updated_at", value: "2026-12-24T12:00:00Z" },
                rows_projected: 420,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    // Empty spaceSlug must short-circuit without firing /spaces//schemas
    assert.deepEqual(await ontologyApi.listSchemas("  "), []);
    assert.equal(requests.length, 0);

    const schemas = await ontologyApi.listSchemas("sales");
    assert.equal(schemas.length, 1);
    assert.equal(schemas[0].namespace, "trade");
    assert.equal(schemas[0].revision, 3);
    assert.equal(schemas[0].objectTypes.length, 2);

    const queryRes = await ontologyApi.queryObjects({
      space_slug: "sales",
      namespace: "trade",
      object_type: "sales_order",
      filters: [{ property: "order_no", op: "contains", value: "SO-" }],
      limit: 10,
    });
    assert.equal(queryRes.total, 1);
    const queryReq = requests.find((r) => r.url.endsWith("/objects/sales_order/query"));
    assert.deepEqual(queryReq?.body?.filters, [
      { property: "order_no", op: "contains", value: "SO-" },
    ]);

    const actRes = await ontologyApi.executeAction({
      space_slug: "sales",
      namespace: "trade",
      action_type: "request_special_discount",
      params: { discount_pct: 25 },
      dry_run: false,
    });
    assert.equal(actRes.status, "pending_approval");
    assert.equal(actRes.approval_id, "apr-2026");
    assert.equal(actRes.audit_id, "exec-99");
    assert.equal(actRes.diff?.[0]?.target, "sales_order/ord-1");
    const actReq = requests.find((r) =>
      r.url.endsWith("/actions/request_special_discount/execute"),
    );
    assert.deepEqual(actReq?.body, { parameters: { discount_pct: 25 }, dry_run: false });

    const conns = await ontologyApi.listConnectors("sales");
    assert.equal(conns.length, 1);
    assert.equal(conns[0].cursor_value, "2026-12-24T12:00:00Z");
    const syncRes = await ontologyApi.triggerConnectorSync("conn-erp-1", "sales");
    assert.equal(syncRes.run_id, "run-7");
    assert.equal(syncRes.rows_upserted, 12);

    const outbox = await ontologyApi.listWritebackOutbox("sales");
    assert.equal(outbox[0].status, "dead_letter");
    const retryRes = await ontologyApi.retryWritebackItem("wb-1", "sales");
    assert.equal(retryRes.status, "pending");
  });

  it("covers closed-loop schema plan/upsert/deployments/rollback, link traverse, action executions/rollback + reason, and connectors CRUD", async () => {
    const seen: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      seen.push({ url, method, body });

      if (url === "/api/v1/ontology/spaces/sales/schemas/plan" && method === "POST") {
        return new Response(
          JSON.stringify({
            diff: {
              namespace: "trade",
              from_version: 2,
              to_version: 3,
              added_objects: ["invoice"],
            },
            effective_schema: SAMPLE_SCHEMA,
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/schemas" && method === "POST") {
        return new Response(
          JSON.stringify({
            record: {
              id: "ont-1",
              org_id: "org-1",
              space_id: "sp-1",
              namespace: "trade",
              version: 3,
              schema_version: "fdbase.ontology/v1",
              base_schema: SAMPLE_SCHEMA,
              effective_schema: SAMPLE_SCHEMA,
              status: "active",
              checksum: "sha256:abc",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
            diff: { namespace: "trade", from_version: 2, to_version: 3 },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/schemas/trade/deployments" && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "dep-1",
                schema_id: "ont-1",
                space_id: "sp-1",
                namespace: "trade",
                version: 3,
                base_schema: SAMPLE_SCHEMA,
                effective_schema: SAMPLE_SCHEMA,
                diff_summary: { namespace: "trade", from_version: 2, to_version: 3 },
                deployed_at: "2026-01-01T00:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/schemas/trade/rollback" && method === "POST") {
        return new Response(
          JSON.stringify({
            record: {
              id: "ont-1",
              org_id: "org-1",
              space_id: "sp-1",
              namespace: "trade",
              version: 4,
              schema_version: "fdbase.ontology/v1",
              base_schema: SAMPLE_SCHEMA,
              effective_schema: SAMPLE_SCHEMA,
              status: "active",
              checksum: "sha256:def",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-02T00:00:00Z",
            },
            diff: { namespace: "trade", from_version: 3, to_version: 4 },
          }),
          { status: 200 },
        );
      }
      if (
        url === "/api/v1/ontology/spaces/sales/namespaces/trade/links/customer_orders/traverse" &&
        method === "POST"
      ) {
        return new Response(
          JSON.stringify({
            namespace: "trade",
            link_path: ["customer_orders"],
            from_object_type: "customer",
            to_object_type: "sales_order",
            items: [{ id: "ord-1", properties: { order_no: "SO-1001" } }],
            edges: [
              {
                link_type: "customer_orders",
                from_id: "cust-1",
                from_uri: "ontology://trade/customer/cust-1",
                to_id: "ord-1",
                to_uri: "ontology://trade/sales_order/ord-1",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (
        url ===
          "/api/v1/ontology/spaces/sales/namespaces/trade/actions/request_special_discount/execute" &&
        method === "POST"
      ) {
        return new Response(
          JSON.stringify({ status: "succeeded", execution_id: "exec-reason-1" }),
          {
            status: 200,
          },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/actions/executions?namespace=trade&limit=20") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "exec-1",
                org_id: "org-1",
                space_id: "sp-1",
                namespace: "trade",
                action_type: "request_special_discount",
                status: "succeeded",
                actor_id: "u-1",
                actor_role: "admin",
                created_at: "2026-01-01T00:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/ontology/spaces/sales/actions/executions/exec-1" && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "exec-1",
            org_id: "org-1",
            space_id: "sp-1",
            namespace: "trade",
            action_type: "request_special_discount",
            status: "succeeded",
            actor_id: "u-1",
            actor_role: "admin",
            created_at: "2026-01-01T00:00:00Z",
          }),
          { status: 200 },
        );
      }
      if (
        url === "/api/v1/ontology/spaces/sales/actions/executions/exec-1/rollback" &&
        method === "POST"
      ) {
        return new Response(
          JSON.stringify({
            id: "exec-1",
            org_id: "org-1",
            space_id: "sp-1",
            namespace: "trade",
            action_type: "request_special_discount",
            status: "rolled_back",
            actor_id: "u-1",
            actor_role: "admin",
            created_at: "2026-01-01T00:00:00Z",
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/connectors/sources" && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "conn-2",
            slug: "pg_orders",
            name: "PG Orders",
            driver: "postgres",
            sync_mode: "incremental_cursor",
            source_table: "orders",
            status: "ready",
          }),
          { status: 201 },
        );
      }
      if (url === "/api/v1/connectors/sources/conn-2?space_slug=sales" && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "conn-2",
            slug: "pg_orders",
            name: "PG Orders",
            driver: "postgres",
            sync_mode: "incremental_cursor",
            source_table: "orders",
            status: "ready",
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/connectors/sources/conn-2?space_slug=sales" && method === "PATCH") {
        return new Response(
          JSON.stringify({
            id: "conn-2",
            slug: "pg_orders",
            name: "PG Orders Updated",
            driver: "postgres",
            sync_mode: "full_refresh",
            source_table: "orders",
            status: "ready",
          }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/connectors/sources/conn-2?space_slug=sales" && method === "DELETE") {
        return new Response(JSON.stringify({ deleted: true, id: "conn-2" }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const planned = await ontologyApi.planSchema("sales", { schema: SAMPLE_SCHEMA });
    assert.equal(planned.diff.to_version, 3);
    assert.equal(planned.effective_schema.namespace, "trade");

    const upserted = await ontologyApi.upsertSchema("sales", { schema: SAMPLE_SCHEMA });
    assert.equal(upserted.record.version, 3);

    const deployments = await ontologyApi.listSchemaDeployments("sales", "trade");
    assert.equal(deployments.length, 1);
    assert.equal(deployments[0].id, "dep-1");

    const rolledBackSchema = await ontologyApi.rollbackSchema("sales", "trade", 2);
    assert.equal(rolledBackSchema.record.version, 4);
    assert.deepEqual(seen.find((s) => s.url.endsWith("/schemas/trade/rollback"))?.body, {
      target_version: 2,
    });

    const traversed = await ontologyApi.traverseLinks({
      space_slug: "sales",
      namespace: "trade",
      link_type: "customer_orders",
      from_ids: ["cust-1"],
      limit: 10,
    });
    assert.equal(traversed.items.length, 1);
    assert.equal(traversed.edges[0].to_id, "ord-1");

    await ontologyApi.executeAction({
      space_slug: "sales",
      namespace: "trade",
      action_type: "request_special_discount",
      params: { discount_pct: 10 },
      dry_run: false,
      reason: "  VIP retention discount  ",
    });
    assert.deepEqual(
      seen.find((s) => s.url.endsWith("/actions/request_special_discount/execute"))?.body,
      { parameters: { discount_pct: 10 }, dry_run: false, reason: "VIP retention discount" },
    );

    const execs = await ontologyApi.listActionExecutions("sales", {
      namespace: "trade",
      limit: 20,
    });
    assert.equal(execs.length, 1);
    const singleExec = await ontologyApi.getActionExecution("sales", "exec-1");
    assert.equal(singleExec.id, "exec-1");
    const rolledBackExec = await ontologyApi.rollbackActionExecution("sales", "exec-1");
    assert.equal(rolledBackExec.status, "rolled_back");

    const createdConn = await ontologyApi.createConnector({
      slug: "pg_orders",
      name: "PG Orders",
      driver: "postgres",
      source_table: "orders",
      space_slug: "sales",
    });
    assert.equal(createdConn.id, "conn-2");
    const fetchedConn = await ontologyApi.getConnector("conn-2", "sales");
    assert.equal(fetchedConn.slug, "pg_orders");
    const updatedConn = await ontologyApi.updateConnector(
      "conn-2",
      { name: "PG Orders Updated", sync_mode: "full_refresh" },
      "sales",
    );
    assert.equal(updatedConn.name, "PG Orders Updated");
    const deletedConn = await ontologyApi.deleteConnector("conn-2", "sales");
    assert.deepEqual(deletedConn, { deleted: true, id: "conn-2" });
  });
});

describe("Progressive Profile UI Navigation Gating (base / fde / workspace / minimal / enterprise)", () => {
  it("gates heavy office modules in base and fde profiles while preserving workspace/enterprise/minimal", () => {
    const empty = new Set<string>();
    assert.equal(isNavAllowedByDataProfile("base", "ontology", empty), true);
    assert.equal(isNavAllowedByDataProfile("base", "tables", empty), true);
    assert.equal(isNavAllowedByDataProfile("base", "meetings", empty), false);
    assert.equal(isNavAllowedByDataProfile("base", "workflows", empty), false);
    assert.equal(isNavAllowedByDataProfile("fde", "workflows", empty), true);
    assert.equal(isNavAllowedByDataProfile("fde", "meetings", empty), false);
    assert.equal(isNavAllowedByDataProfile("workspace", "meetings", empty), null);
    assert.equal(isNavAllowedByDataProfile("enterprise", "meetings", empty), null);
    assert.equal(resolveProfilePreferredNav("base"), "ontology");
    assert.equal(resolveProfilePreferredNav("fde"), "ontology");
    assert.equal(resolveProfilePreferredNav("workspace"), null);

    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      // 1. `base` profile with mounted `mod-dev-studio` enables ontology/spaces/tables/dev_studio and hides office suite
      registry.applyUIManifest({
        profile: "base",
        capabilities: {},
        extensions: [
          { slug: "mod-ontology", enabled: true },
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-tables", enabled: true },
          { slug: "mod-dev-studio", enabled: true },
        ],
        slots: [],
      });
      const baseCaps = registry.getCapabilitiesSnapshot();
      assert.equal(baseCaps.defaultNav, "ontology");
      assert.equal(baseCaps.isNavEnabled("ontology"), true);
      assert.equal(baseCaps.isNavEnabled("spaces"), true);
      assert.equal(baseCaps.isNavEnabled("tables"), true);
      assert.equal(baseCaps.isNavEnabled("dev_studio"), true);
      assert.equal(baseCaps.isNavEnabled("workflows"), false);
      assert.equal(baseCaps.isNavEnabled("meetings"), false);
      assert.equal(baseCaps.isNavEnabled("projects"), false);
      assert.equal(baseCaps.isNavEnabled("hub"), false);
      // Non-route slots for disabled office modules must also be gated in `base`
      assert.equal(
        registry.getVisibleSlots("command.provider").some((s) => s.navKey === "hub"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("hub.contextProvider").some((s) => s.navKey === "meetings"),
        false,
      );

      // Non-route slots for disabled optional modules must also be gated in `base` (SettingsChannelsTab, SpacesCloudTab, SpacesConnectorsTab)
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
        "SettingsChannelsTab must be hidden in base profile",
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
        "SpacesCloudTab must be hidden in base profile",
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
        "SpacesConnectorsTab must be hidden in base profile",
      );

      // 1b. `base` profile WITHOUT extensions array still hides channels/cloud/kb-connectors via profile-gating
      registry.applyUIManifest({ profile: "base", capabilities: {}, slots: [] });
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("hub"), false);

      // 2. `base` profile with empty extensions must NOT bypass strictGate for optional modules like dev_studio
      registry.applyUIManifest({ profile: "base", capabilities: {}, extensions: [], slots: [] });
      const baseStrictCaps = registry.getCapabilitiesSnapshot();
      assert.equal(baseStrictCaps.defaultNav, "ontology");
      assert.equal(baseStrictCaps.isNavEnabled("ontology"), true);
      assert.equal(baseStrictCaps.isNavEnabled("dev_studio"), false);

      // 3. `fde` profile gates workflows & kb-connectors on strictGate when absent, enables when mounted, and always hides channels/cloud/hub
      registry.applyUIManifest({ profile: "fde", capabilities: {}, extensions: [], slots: [] });
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("workflows"), false);
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );

      registry.applyUIManifest({
        profile: "fde",
        capabilities: {},
        extensions: [
          { slug: "mod-workflows", enabled: true },
          { slug: "kb-connectors", enabled: true },
        ],
        slots: [],
      });
      const fdeCaps = registry.getCapabilitiesSnapshot();
      assert.equal(fdeCaps.defaultNav, "ontology");
      assert.equal(fdeCaps.isNavEnabled("workflows"), true);
      assert.equal(fdeCaps.isNavEnabled("meetings"), false);
      assert.equal(fdeCaps.isNavEnabled("hub"), false);
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        true,
        "FDE profile with kb-connectors mounted must expose SpacesConnectorsTab",
      );
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
        "FDE profile without channels must hide SettingsChannelsTab",
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
        "FDE profile without cloud-assets must hide SpacesCloudTab",
      );

      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: {},
        extensions: [
          { slug: "ext-conversations", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "mod-ontology", enabled: true },
        ],
        slots: [],
      });
      const entCaps = registry.getCapabilitiesSnapshot();
      assert.equal(entCaps.defaultNav, "hub");
      assert.equal(entCaps.isNavEnabled("meetings"), true);
      assert.equal(entCaps.isNavEnabled("ontology"), true);

      // 4. `enterprise` profile with ext-conversations omitted hides hub and falls back defaultNav to ontology
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: {},
        extensions: [{ slug: "mod-ontology", enabled: true }],
        slots: [],
      });
      const entNoHubCaps = registry.getCapabilitiesSnapshot();
      assert.equal(entNoHubCaps.isNavEnabled("hub"), false);
      assert.equal(entNoHubCaps.defaultNav, "ontology");
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
    } finally {
      dispose();
    }
  });
});

describe("OntologyStudioView SSR rendering across all 4 tabs", () => {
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

  it("renders Objects, Actions, Connectors, and Developer OSDK/MCP tabs cleanly without runtime errors", async () => {
    const [{ I18nProvider }, { OntologyStudioView }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/ontology/OntologyStudioView.tsx") as Promise<{
        OntologyStudioView: React.ComponentType<Record<string, unknown>>;
      }>,
    ]);

    const baseProps = {
      spaces: [{ id: "sp-1", slug: "sales", name: "Sales" }],
      selectedSpaceSlug: "sales",
      initialSchemas: [SAMPLE_SCHEMA],
      initialConnectors: SAMPLE_CONNECTORS,
      initialOutbox: SAMPLE_OUTBOX,
    };

    for (const tab of ["objects", "actions", "connectors", "sdk"] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(OntologyStudioView, { ...baseProps, initialTab: tab }),
        ),
      );
      assert.match(html, /data-testid="ontology-studio-view"/);
      assert.equal(/undefined|NaN/.test(html), false, `tab ${tab} rendered undefined/NaN`);
      if (tab === "objects") {
        assert.match(html, /销售订单|Sales Order/);
        assert.match(html, /data-hci-layer="l2"/);
      } else if (tab === "actions") {
        assert.match(html, /申请特批折扣|Request Special Discount/);
      } else if (tab === "connectors") {
        assert.match(html, /ERP Customer Sync/);
        assert.match(html, /update_order_discount/);
      } else if (tab === "sdk") {
        assert.match(html, /mcp\.json/);
        assert.match(html, /fdbase ontology codegen/);
      }
    }
  });
});
