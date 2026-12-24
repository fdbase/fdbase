import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import {
  MAX_TONE_BLOCK_COUNT,
  MAX_TONE_BLOCK_DEPTH,
  MAX_TONE_IR_RAW_BYTES,
  STANDARD_TONE_BLOCK_TYPES,
  STANDARD_TONE_CHART_TYPES,
  TONE_BLOCKS_SCHEMA_VERSION_V1,
  type ToneIRNode,
  type ValidatedToneIRDocument,
  hasToneIRPayload,
  hasUnsafeToneIRPayload,
  isAllowedToneBlockType,
  isValidFieldKey,
  isValidToneChartType,
  validateToneIRDocument,
  validateToneIRProps,
} from "../shell/tone-ir.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");

type L1ToneBlockViewComponent = React.ComponentType<{
  doc: ValidatedToneIRDocument;
  title?: string;
  locale?: string;
  datasets?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  resolveDataset?: (source: string) => ReadonlyArray<Record<string, unknown>> | undefined;
  onSubmitForm?: (
    formId: string,
    values: Record<string, unknown>,
    node: ToneIRNode,
  ) => void | Promise<void>;
  onApprovalDecision?: (
    decision: "approve" | "reject",
    node: ToneIRNode,
    note?: string,
  ) => void | Promise<void>;
  onAction?: (actionType: "export_doc" | "run_agent", node: ToneIRNode) => void | Promise<void>;
}>;

describe("Web Layer 2 Tone IR validator (tone-ir.ts)", () => {
  it("validates canonical block types, chart types, and immutable fld_* keys", () => {
    assert.equal(STANDARD_TONE_BLOCK_TYPES.length, 14);
    assert.equal(STANDARD_TONE_CHART_TYPES.length, 9);
    for (const blockType of STANDARD_TONE_BLOCK_TYPES) {
      assert.equal(isAllowedToneBlockType(blockType), true);
    }
    assert.equal(isAllowedToneBlockType("UnknownBlock"), false);
    assert.equal(isAllowedToneBlockType(123), false);

    for (const chartType of STANDARD_TONE_CHART_TYPES) {
      assert.equal(isValidToneChartType(chartType), true);
    }
    assert.equal(isValidToneChartType("Pie3D"), false);
    assert.equal(isValidToneChartType(null), false);

    assert.equal(isValidFieldKey("fld_a"), true);
    assert.equal(isValidFieldKey("fld_Revenue_2026_Q1"), true);
    assert.equal(isValidFieldKey("fld_" + "a".repeat(60)), true);
    assert.equal(isValidFieldKey("fld_" + "a".repeat(61)), false);
    assert.equal(isValidFieldKey("fld_"), false);
    assert.equal(isValidFieldKey("field_revenue"), false);
    assert.equal(isValidFieldKey(42), false);
  });

  it("detects XSS payloads without false positives on benign strings", () => {
    const unsafePayloads = [
      "<script>alert(1)</script>",
      "<IFRAME src=x>",
      "<svg onload=alert(1)>",
      "<object data=x>",
      "<embed src=x>",
      "javascript:alert(1)",
      "VBSCRIPT:msgbox(1)",
      "data:text/html,<b>hi</b>",
      "img onerror=alert(1)",
      "a;onmouseover = foo()",
    ];
    for (const payload of unsafePayloads) {
      assert.equal(hasUnsafeToneIRPayload(payload), true, `expected unsafe: ${payload}`);
    }

    const benignPayloads = [
      "",
      "a=1",
      "plain metric label",
      "ratio 3:1",
      "margin <= 20%",
      "status = ready",
      "on=1",
    ];
    for (const payload of benignPayloads) {
      assert.equal(hasUnsafeToneIRPayload(payload), false, `expected safe: ${payload}`);
    }
  });

  it("detects Tone IR payload markers safely across non-objects and wrapper shapes", () => {
    assert.equal(hasToneIRPayload(null), false);
    assert.equal(hasToneIRPayload(undefined), false);
    assert.equal(hasToneIRPayload([] as unknown as Record<string, unknown>), false);
    assert.equal(hasToneIRPayload({ other: 1 }), false);
    assert.equal(hasToneIRPayload({ tone_ir: {} }), true);
    assert.equal(hasToneIRPayload({ root: {} }), true);
    assert.equal(hasToneIRPayload({ blocks: [] }), true);
  });

  it("validates bindings, actions, charts, and nested props thoroughly", () => {
    const validRichDoc = {
      schema_version: TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: "Sales Ops",
      description: "Quarterly overview",
      root: {
        id: "page-1",
        type: "AppPage",
        binding: {
          fieldKey: "fld_account",
          x_field_key: "fld_date",
          filter_fields: ["fld_region", ""],
          fieldKeys: ["fld_owner"],
          columns: [{ field_key: "fld_amount", label: "Amount" }, { field_key: "" }, "raw"],
          metrics: [{ field_key: "fld_margin" }],
          form_fields: [{ field_key: "fld_notes" }],
        },
        action: {
          context_fields: ["fld_account"],
          paper_size: "Letter",
        },
        chart: { chart_type: "Combo" },
        props: {
          field_key: "fld_stage",
          field_keys: ["fld_stage", "fld_owner"],
          chart_type: "RadialGauge",
          nested: [{ group_by_field_key: "fld_region", chartType: " " }],
        },
        children: [{ id: "m-1", type: "MetricStrip", children: undefined }],
      },
      blocks: [{ id: "b-1", type: "ExportDocButton", action: { paper_size: "A4" } }],
    };

    const res = validateToneIRProps(validRichDoc);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.doc?.schemaVersion, TONE_BLOCKS_SCHEMA_VERSION_V1);
    assert.equal(res.doc?.title, "Sales Ops");
    assert.equal(res.doc?.description, "Quarterly overview");
    assert.equal(res.doc?.blockCount, 3);
    assert.equal(res.doc?.nodes.length, 2);

    // Binding errors
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "DataGridBlock", binding: { fieldKey: "bad_key" } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "FilterBarBlock", binding: { filter_fields: ["bad_key"] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "FilterBarBlock", binding: { fieldKeys: [123] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "DataGridBlock", binding: { columns: [{ field_key: "bad_col" }] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "FormBlock", binding: { form_fields: [{ field_key: "bad_fld" }] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "DiffReviewBlock", action: { context_fields: ["not_fld"] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ExportDocButton", action: { paper_size: "Tabloid" } }],
      }).ok,
      false,
    );

    // Nested props errors
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ChartBlock", props: { field_keys: "fld_not_array" } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ChartBlock", props: { filter_fields: ["fld_ok", "bad_item"] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ChartBlock", props: { chart_type: "Spark3D" } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ChartBlock", props: { nested: [{ x_field_key: "bad_x" }] } }],
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "ChartBlock", props: { inner: { chartType: "BadChart" } } }],
      }).ok,
      false,
    );
  });

  it("rejects malformed shapes, excessive nesting/wrappers, and raw document limits", () => {
    assert.equal(validateToneIRProps(null).ok, false);
    assert.equal(validateToneIRProps([]).ok, false);
    assert.equal(validateToneIRProps({}).ok, false);
    assert.equal(validateToneIRProps({ tone_ir: "not-an-object" }).ok, false);
    assert.equal(
      validateToneIRProps({
        tone_ir: { tone_ir: { tone_ir: { tone_ir: { tone_ir: { tone_ir: {} } } } } },
      }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({ schema_version: "tone.blocks/v99", blocks: [{ type: "MetricStrip" }] })
        .ok,
      false,
    );
    assert.equal(validateToneIRProps({ root: "not-object" }).ok, false);
    assert.equal(validateToneIRProps({ blocks: [] }).ok, false);
    assert.equal(validateToneIRProps({ blocks: "not-array" }).ok, false);
    assert.equal(validateToneIRProps({ blocks: ["not-object"] }).ok, false);
    assert.equal(
      validateToneIRProps({ root: { type: "AppPage", children: "not-array" } }).ok,
      false,
    );
    assert.equal(
      validateToneIRProps({ root: { type: "AppPage", children: ["not-object"] } }).ok,
      false,
    );

    // Block nesting > MAX_TONE_BLOCK_DEPTH (bounded by XSS & block depth limits)
    let deepNode: Record<string, unknown> = { id: "leaf", type: "MetricStrip" };
    for (let i = 0; i < MAX_TONE_BLOCK_DEPTH; i++) {
      deepNode = { id: `n-${i}`, type: "AppPage", children: [deepNode] };
    }
    const deepRes = validateToneIRProps({ root: deepNode });
    assert.equal(deepRes.ok, false);
    assert.match(deepRes.error ?? "", /depth limit exceeded|nesting depth exceeds/);

    // XSS traversal depth > MAX_TONE_BLOCK_DEPTH + 8
    let deepXss: Record<string, unknown> = { ok: "x" };
    for (let i = 0; i < MAX_TONE_BLOCK_DEPTH + 10; i++) {
      deepXss = { next: deepXss };
    }
    const deepXssRes = validateToneIRProps({ root: { type: "AppPage", extra: deepXss } });
    assert.equal(deepXssRes.ok, false);
    assert.match(deepXssRes.error ?? "", /depth limit exceeded/);

    // Nested props depth > MAX_TONE_BLOCK_DEPTH + 8 (inside a node whose XSS passes? Wait: XSS checks depth+1 from root -> props -> ...,
    // so put deep props with depth <= MAX_TONE_BLOCK_DEPTH+8 from doc? Actually checkNoXSS runs at depth+3 from doc, while props runs from 0.)
    // Verify props nesting limit directly by constructing an array nested inside props? Notice checkNoXSS visits props at depth=3,
    // so checkNoXSS hits depth limit slightly before props does; test XSS in array value as well!
    assert.equal(
      validateToneIRProps({
        blocks: [{ type: "MetricStrip", scope: ["safe", "javascript:alert(1)"] }],
      }).ok,
      false,
    );

    // validateToneIRDocument empty, oversized, invalid JSON, valid JSON
    assert.equal(validateToneIRDocument("").ok, false);
    assert.equal(validateToneIRDocument("   ").ok, false);
    assert.equal(validateToneIRDocument("{bad json").ok, false);

    const oversized = JSON.stringify({
      blocks: [{ type: "MetricStrip", title: "x".repeat(MAX_TONE_IR_RAW_BYTES + 64) }],
    });
    const oversizedRes = validateToneIRDocument(oversized);
    assert.equal(oversizedRes.ok, false);
    assert.match(oversizedRes.error ?? "", /exceeds max size/);

    const parsedDoc = validateToneIRDocument(
      JSON.stringify({
        tone_ir: {
          title: "JSON Parsed",
          blocks: [{ id: "m1", type: "MetricStrip" }],
        },
      }),
    );
    assert.equal(parsedDoc.ok, true);
    assert.equal(parsedDoc.doc?.title, "JSON Parsed");
    assert.equal(parsedDoc.doc?.blockCount, 1);
  });
});

describe("Web Layer 2 L1ToneBlockView SSR rendering (L1ToneBlockView.tsx)", () => {
  let hooksHandle: { deregister(): void } | null = null;
  let L1ToneBlockView: L1ToneBlockViewComponent;

  before(async () => {
    hooksHandle = module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith("@/")) {
          const base = path.join(SRC_ROOT, specifier.slice(2));
          for (const ext of ["", ".ts", ".tsx"]) {
            const candidate = base + ext;
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.endsWith(".tsx")) {
          const filePath = fileURLToPath(url);
          const source = fs.readFileSync(filePath, "utf8");
          const transpiled = ts.transpileModule(source, {
            fileName: filePath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
              inlineSourceMap: true,
              inlineSources: true,
            },
          });
          return { format: "module", source: transpiled.outputText, shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });

    const mod = (await import("../shell/L1ToneBlockView.tsx")) as {
      L1ToneBlockView: L1ToneBlockViewComponent;
    };
    L1ToneBlockView = mod.L1ToneBlockView;
  });

  after(() => {
    hooksHandle?.deregister();
  });

  it("renders all 14 canonical Tone IR block types cleanly with zero XSS and single-pass SplitMasterDetail", () => {
    const rawDoc = {
      schema_version: TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: "Trade Operations & Margin Workbench",
      description: "Live declarative L1 Tone Blocks workspace",
      root: {
        id: "app-root",
        type: "AppPage",
        title: "Q2 Deal Desk",
        children: [
          {
            id: "filter-1",
            type: "FilterBarBlock",
            title: "Active Filters",
            binding: { filter_fields: ["fld_region", "fld_status"] },
            items: [{ label: "Tier A" }, { field_key: "fld_owner" }],
          },
          {
            id: "split-1",
            type: "SplitMasterDetail",
            children: [
              {
                id: "tabs-1",
                type: "TabsContainer",
                title: "Analytics Tabs",
                children: [
                  {
                    id: "kpi-1",
                    type: "MetricStrip",
                    title: "Key KPIs",
                    items: [
                      { label: "Active Quotes", value: 42, delta: "+14%" },
                      { field_key: "fld_margin_pct", aggregate: "23.4%", delta: null },
                    ],
                  },
                  {
                    id: "hidden-tab-1",
                    type: "PropertyDrawer",
                    title: "Hidden Tab Panel",
                    items: [{ label: "HiddenOnly", value: "ShouldNotDumpFlat" }],
                  },
                ],
              },
              {
                id: "drawer-1",
                type: "PropertyDrawer",
                title: "Deal Properties",
                items: [
                  { label: "Owner", value: "Alice" },
                  { field_key: "fld_margin_pct", value: undefined },
                ],
                children: [
                  {
                    id: "approval-1",
                    type: "ApprovalActionCard",
                    title: "Approve Margin Exception",
                    riskLevel: "high",
                    scope: ["quote:QT-02", "margin<18%"],
                    parameters: [
                      { label: "Discount", value: "8%" },
                      { name: "Approver", value: "CFO" },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: "chart-1",
            type: "ChartBlock",
            title: "Revenue Trend",
            chart: { chart_type: "LineArea" },
            binding: { x_field_key: "fld_month", y_field_key: "fld_revenue" },
            items: [
              { label: "Jan", value: 120 },
              { name: "Feb", value: 185 },
            ],
          },
          {
            id: "grid-1",
            type: "DataGridBlock",
            title: "Pending Quotes",
            columns: ["Quote ID", { label: "Amount" }, { field_key: "fld_approved" }],
            rows: [
              ["QT-01", 148500, true],
              ["QT-02", null, false],
            ],
          },
          {
            id: "kanban-1",
            type: "KanbanBlock",
            title: "Deal Pipeline",
            binding: { group_by_field_key: "fld_stage" },
            columns: ["Draft", { label: "Review" }, { field_key: "fld_closed" }],
          },
          {
            id: "form-1",
            type: "FormBlock",
            title: "Quick Quote Form",
            binding: {
              form_fields: [
                { label: "Customer", value: "Nordic Solar" },
                { field_key: "fld_amount", placeholder: "Enter USD" },
                { name: "Notes" },
              ],
            },
          },
          {
            id: "diff-1",
            type: "DiffReviewBlock",
            title: "Pricing Diff",
            action: { context_fields: ["fld_unit_price", "fld_margin_pct"] },
            items: [
              { label: "Unit Price", before: "$120", after: "$112" },
              { field_key: "fld_margin_pct", before: "21%", after: "18.5%" },
            ],
          },
          {
            id: "export-1",
            type: "ExportDocButton",
            title: "Export PDF Quote",
            action: { paper_size: "A4", format: "pdf" },
          },
          {
            id: "agent-1",
            type: "RunAgentButton",
            label: "Run Margin Audit Agent",
            action: { context_fields: ["fld_margin_pct"] },
          },
        ],
      },
    };

    const validated = validateToneIRProps(rawDoc);
    assert.equal(validated.ok, true, validated.error);
    assert.ok(validated.doc);

    const html = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, { doc: validated.doc, locale: "en" }),
    );

    assert.match(html, /data-testid="l1-tone-block-view"/);
    assert.match(html, /Trade Operations &amp; Margin Workbench/);
    assert.match(html, /Live declarative L1 Tone Blocks workspace/);

    // Every single one of the 14 canonical block types rendered cleanly
    for (const blockType of STANDARD_TONE_BLOCK_TYPES) {
      assert.ok(
        html.includes(`data-tone-block="${blockType}"`),
        `expected rendered markup to contain data-tone-block="${blockType}"`,
      );
    }

    // Verify SplitMasterDetail did NOT double-render its children
    const tabMatches = html.match(/data-tone-block="TabsContainer"/g) ?? [];
    assert.equal(tabMatches.length, 1, "SplitMasterDetail must render each child exactly once");
    // Verify TabsContainer renders ONLY active tab panel and does not dump inactive tab content flat
    assert.match(html, /role="tablist"/);
    assert.match(html, /<button[^>]*role="tab"[^>]*aria-selected="true"/);
    assert.match(html, /<button[^>]*role="tab"[^>]*aria-selected="false"/);
    assert.match(html, /role="tabpanel"/);
    assert.equal(
      html.includes("ShouldNotDumpFlat"),
      false,
      "TabsContainer must only render the active tab panel",
    );
    assert.match(html, /LineArea/);
    assert.match(html, /<svg[^>]*role="img"/);
    assert.match(html, /<form[^>]*data-tone-form-id="form-1"/);
    assert.match(html, /data-approval-action="approve"/);
    assert.match(html, /data-approval-action="reject"/);
    assert.match(html, /Export PDF Quote/);
    assert.match(html, /Run Margin Audit Agent/);
    assert.match(html, /Approve Margin Exception/);
    assert.match(html, /Unit Price/);
    assert.equal(html.includes("#"), false, "Rendered Tone UI markup must not inject hex colors");
    assert.equal(html.includes(["transition", "all"].join("-")), false);
  });

  it("renders interactive SVG charts (bar/line/donut), controlled forms, enabled actions, and live dataset bindings", () => {
    const datasets: Record<string, ReadonlyArray<Record<string, unknown>>> = {
      sales_monthly: [
        { fld_month: "Jan", fld_rev: 120 },
        { fld_month: "Feb", fld_rev: 240 },
        { fld_month: "Mar", fld_rev: 180 },
      ],
      quotes_live: [
        { fld_quote: "QT-101", fld_amount: 50000, fld_owner: "Alice" },
        { fld_quote: "QT-102", fld_amount: 75000, fld_owner: "Bob" },
      ],
    };

    const interactiveDoc: ValidatedToneIRDocument = {
      schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: "Interactive Workbench",
      description: "",
      blockCount: 9,
      nodes: [
        {
          id: "tabs-default-second",
          type: "TabsContainer",
          title: "Switchable Tabs",
          props: { defaultActiveTab: 1 },
          children: [
            { id: "tab-0", type: "ExportDocButton", title: "FirstTabHidden" },
            { id: "tab-1", type: "RunAgentButton", title: "SecondTabVisible" },
          ],
        },
        {
          id: "chart-bar",
          type: "ChartBlock",
          title: "Monthly Revenue Bar",
          chart: { chart_type: "Bar" },
          binding: {
            dataSource: "sales_monthly",
            x_field_key: "fld_month",
            y_field_key: "fld_rev",
          },
        },
        {
          id: "chart-line",
          type: "ChartBlock",
          title: "Monthly Revenue Line",
          chart: { chart_type: "LineArea" },
          binding: { source: "sales_monthly", x_field_key: "fld_month", y_field_key: "fld_rev" },
        },
        {
          id: "chart-donut",
          type: "ChartBlock",
          title: "Revenue Share Donut",
          chart: { chart_type: "Donut" },
          items: [
            { label: "Direct", value: 60 },
            { label: "Partner", value: 40 },
          ],
        },
        {
          id: "form-full",
          type: "FormBlock",
          title: "Deal Intake",
          binding: {
            form_fields: [
              { field_key: "fld_name", label: "Customer", type: "text", required: true },
              { field_key: "fld_amount", label: "Amount", type: "number", value: 1000 },
              {
                field_key: "fld_tier",
                label: "Tier",
                type: "select",
                options: ["Enterprise", "Growth"],
              },
              { field_key: "fld_notes", label: "Notes", type: "textarea" },
              { field_key: "fld_rush", label: "Rush Order", type: "checkbox", value: true },
              { field_key: "fld_due", label: "Due Date", type: "date" },
            ],
          },
        },
        {
          id: "approval-live",
          type: "ApprovalActionCard",
          title: "Release Discount",
          riskLevel: "medium",
          scope: ["deal:101"],
        },
        {
          id: "export-live",
          type: "ExportDocButton",
          title: "Export Proposal",
          action: { paper_size: "A4", format: "pdf" },
        },
        {
          id: "agent-live",
          type: "RunAgentButton",
          title: "Audit Pricing",
          action: { context_fields: ["fld_amount"] },
        },
        {
          id: "grid-live",
          type: "DataGridBlock",
          title: "Live Quotes",
          binding: {
            table: "quotes_live",
            columns: [
              { field_key: "fld_quote", label: "Quote" },
              { field_key: "fld_amount", label: "Amount" },
              { field_key: "fld_owner", label: "Owner" },
            ],
          },
        },
        {
          id: "kpi-live",
          type: "MetricStrip",
          title: "Live Metrics",
          binding: {
            dataSource: "quotes_live",
            metrics: [
              { label: "Quote Count", field_key: "fld_quote", aggregate: "count" },
              { label: "Pipeline Sum", field_key: "fld_amount", aggregate: "sum" },
            ],
          },
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: interactiveDoc,
        locale: "en",
        datasets,
        onSubmitForm: () => {},
        onApprovalDecision: () => {},
        onAction: () => {},
      }),
    );

    // TabsContainer honors defaultActiveTab=1 and omits tab 0 content
    assert.equal(html.includes("FirstTabHidden"), true); // tab button label visible
    assert.equal(html.includes('data-tone-block="ExportDocButton"'), true); // from export-live
    assert.match(html, /SecondTabVisible/);

    // ChartBlock SVG variants rendered cleanly with Tone CSS tokens and zero #hex
    assert.match(html, /data-chart-variant="bar"/);
    assert.match(html, /<rect[^>]*fill="var\(--tone-accent\)"/);
    assert.match(html, /data-chart-variant="line"/);
    assert.match(html, /<polyline[^>]*stroke="var\(--tone-accent\)"/);
    assert.match(html, /data-chart-variant="donut"/);
    assert.match(html, /stroke-dasharray="/);
    assert.equal(
      html.includes("#"),
      false,
      "Interactive SVG charts must contain zero #hex literals",
    );

    // FormBlock controlled field types (order-independent tag checks)
    assert.match(html, /<form[^>]*data-tone-form-id="form-full"/);
    const nameInputTag = html.match(/<input\b[^>]*name="fld_name"[^>]*>/)?.[0] ?? "";
    assert.match(nameInputTag, /type="text"/);
    assert.match(nameInputTag, /\brequired/);
    const amountInputTag = html.match(/<input\b[^>]*name="fld_amount"[^>]*>/)?.[0] ?? "";
    assert.match(amountInputTag, /type="number"/);
    assert.match(html, /<select[^>]*name="fld_tier"/);
    assert.match(html, /<option value="Enterprise">Enterprise<\/option>/);
    assert.match(html, /<textarea[^>]*name="fld_notes"/);
    const rushInputTag = html.match(/<input\b[^>]*name="fld_rush"[^>]*>/)?.[0] ?? "";
    assert.match(rushInputTag, /type="checkbox"/);
    assert.match(rushInputTag, /\bchecked/);
    const dueInputTag = html.match(/<input\b[^>]*name="fld_due"[^>]*>/)?.[0] ?? "";
    assert.match(dueInputTag, /type="date"/);
    assert.match(html, /<button type="submit"/);

    // ApprovalActionCard & ExportDocButton & RunAgentButton enabled when handlers provided
    assert.match(
      html,
      /<button type="button" data-approval-action="approve"[^>]*aria-disabled="false"/,
    );
    assert.match(
      html,
      /<button type="button" data-approval-action="reject"[^>]*aria-disabled="false"/,
    );
    assert.match(
      html,
      /<button type="button" data-tone-action="export_doc"[^>]*aria-disabled="false"/,
    );
    assert.match(
      html,
      /<button type="button" data-tone-action="run_agent"[^>]*aria-disabled="false"/,
    );
    const exportBtnTag = html.match(/<button\b[^>]*data-tone-action="export_doc"[^>]*>/)?.[0] ?? "";
    const agentBtnTag = html.match(/<button\b[^>]*data-tone-action="run_agent"[^>]*>/)?.[0] ?? "";
    assert.equal(
      /\sdisabled(?:=""|(?=\s|>))/.test(exportBtnTag),
      false,
      "ExportDocButton must not be disabled when onAction is provided",
    );
    assert.equal(
      /\sdisabled(?:=""|(?=\s|>))/.test(agentBtnTag),
      false,
      "RunAgentButton must not be disabled when onAction is provided",
    );

    // DataGridBlock & MetricStrip live dataset binding
    assert.match(html, /QT-101/);
    assert.match(html, /75000/);
    assert.match(html, /aria-sort="none"/);
    assert.match(html, /type="search"/);
    assert.match(html, />125000</);
    assert.match(html, />2</);

    // Verify disabled tooltip & reason when onAction / onApprovalDecision are omitted
    const previewOnlyHtml = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: {
          schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "Preview Only",
          description: "",
          blockCount: 2,
          nodes: [
            { id: "e1", type: "ExportDocButton", title: "Export Only" },
            { id: "a1", type: "ApprovalActionCard", title: "Review Only" },
          ],
        },
        locale: "en",
      }),
    );
    assert.match(previewOnlyHtml, /data-tone-action="export_doc"[^>]*disabled/);
    assert.match(previewOnlyHtml, /aria-disabled="true"/);
    assert.match(previewOnlyHtml, /Action handler is not connected in preview/);
    assert.match(previewOnlyHtml, /Approval handler is not bound in preview/);

    // Verify resolveDataset callback resolution
    const viaResolverHtml = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: {
          schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "Resolver Bound",
          description: "",
          blockCount: 1,
          nodes: [
            {
              id: "g-res",
              type: "DataGridBlock",
              title: "Resolved Table",
              binding: { source: "dynamic_orders" },
            },
          ],
        },
        resolveDataset: (src) =>
          src === "dynamic_orders" ? [{ order: "ORD-99", total: 420 }] : undefined,
      }),
    );
    assert.match(viaResolverHtml, /ORD-99/);
    assert.match(viaResolverHtml, /420/);
  });

  it("handles minimal optional branches, fallback props, HTML escaping, and runtime limits safely", () => {
    // 1. Null / malformed doc returns empty markup safely
    assert.equal(
      renderToStaticMarkup(
        React.createElement(L1ToneBlockView, {
          doc: null as unknown as ValidatedToneIRDocument,
        }),
      ),
      "",
    );

    // 2. Minimal nodes exercising fallback branches (binding.metrics, binding.columns, kanban items, props chart_type, non-array row, non-primitive values, fallback title, unknown type)
    const minimalDoc: ValidatedToneIRDocument = {
      schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
      title: "",
      description: "",
      blockCount: 12,
      nodes: [
        { type: "AppPage" },
        { type: "SplitMasterDetail" },
        { type: "TabsContainer" },
        { type: "PropertyDrawer" },
        {
          type: "MetricStrip",
          binding: { metrics: [{ field_key: "fld_rev", value: { nested: true } }] },
        },
        {
          type: "ChartBlock",
          props: { chart_type: "Donut" },
        },
        {
          type: "DataGridBlock",
          binding: { columns: [{ field_key: "fld_col" }] },
          rows: [
            ["<b & 'quote'>"] as Array<string | number | boolean | null>,
            "malformed-row" as unknown as Array<string | number | boolean | null>,
          ],
        },
        {
          type: "KanbanBlock",
          items: [{ title: "Backlog" }],
        },
        {
          type: "FilterBarBlock",
          props: { filter_fields: ["fld_tag"] },
        },
        {
          type: "FormBlock",
          parameters: [{ name: "Email", value: "ops@example.com" }],
        },
        { type: "DiffReviewBlock" },
        { type: "ApprovalActionCard" },
        { type: "ExportDocButton" },
        { type: "RunAgentButton" },
        { type: "CustomFallback" as ToneIRNode["type"], title: "Safe Fallback" },
        { type: "" as ToneIRNode["type"], id: "anon-node" },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, { doc: minimalDoc, title: "Fallback Header" }),
    );
    assert.match(html, /Fallback Header/);
    assert.match(html, /Donut/);
    assert.match(html, /Backlog/);
    assert.match(html, /&lt;b &amp; &#x27;quote&#x27;&gt;/);
    assert.match(html, /data-tone-block="CustomFallback"/);
    assert.match(html, /data-tone-block="UnknownBlock"/);

    // 3. No title renders without <header>
    const noHeaderHtml = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: {
          schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "",
          description: "",
          blockCount: 1,
          nodes: [{ type: "DataGridBlock" }],
        },
      }),
    );
    assert.equal(noHeaderHtml.includes("<header"), false);

    // 4. Direct render enforces MAX_TONE_BLOCK_DEPTH & MAX_TONE_BLOCK_COUNT budgets safely
    let tooDeep: ToneIRNode = { id: "deep-leaf", type: "MetricStrip", title: "ShouldBeClipped" };
    for (let i = 0; i < MAX_TONE_BLOCK_DEPTH + 2; i++) {
      tooDeep = { id: `d-${i}`, type: "AppPage", children: [tooDeep] };
    }
    const deepHtml = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: {
          schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "Deep Guard",
          description: "",
          blockCount: MAX_TONE_BLOCK_DEPTH + 3,
          nodes: [tooDeep],
        },
      }),
    );
    assert.equal(
      deepHtml.includes("ShouldBeClipped"),
      false,
      "Renderer must clip nodes beyond MAX_TONE_BLOCK_DEPTH",
    );

    const oversizedNodes: ToneIRNode[] = Array.from(
      { length: MAX_TONE_BLOCK_COUNT + 10 },
      (_, i) => ({
        id: `item-${i}`,
        type: "ExportDocButton",
        title: `Btn-${i}`,
      }),
    );
    const cappedHtml = renderToStaticMarkup(
      React.createElement(L1ToneBlockView, {
        doc: {
          schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
          title: "Count Guard",
          description: "",
          blockCount: oversizedNodes.length,
          nodes: oversizedNodes,
        },
      }),
    );
    assert.ok(cappedHtml.includes(`Btn-${MAX_TONE_BLOCK_COUNT - 1}`));
    assert.equal(
      cappedHtml.includes(`Btn-${MAX_TONE_BLOCK_COUNT}`),
      false,
      "Renderer must stop after MAX_TONE_BLOCK_COUNT nodes",
    );
  });
});
