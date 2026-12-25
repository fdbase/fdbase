import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import {
  buildGalleryCardModel,
  resolveGalleryFields,
} from "../components/tables/table-gallery-utils.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-gal",
    field_key: "col",
    name: "Col",
    type: "text",
    ...overrides,
  };
}

function makeRecord(
  id: string,
  autoNumber: number,
  data: Record<string, unknown>,
  extra?: Partial<TableRecord>,
): TableRecord {
  return {
    id,
    table_id: "t-gal",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-04-01T00:00:00Z",
    updated_at: "2026-04-01T00:00:00Z",
    ...extra,
  };
}

describe("table-gallery-utils: field resolution & card model projection", () => {
  const fields: TableField[] = [
    makeField({ id: "f-auto", field_key: "auto", name: "No.", type: "auto_number" }),
    makeField({ id: "f-title", field_key: "product", name: "Product", type: "text" }),
    makeField({
      id: "f-stage",
      field_key: "stage",
      name: "Stage",
      type: "single_select",
      options: {
        choices: [
          { value: "quoting", label: "Quoting / 报价中", color: "blue" },
          { value: "won", label: "Won / 已成交", color: "green" },
        ],
      },
    }),
    makeField({
      id: "f-price",
      field_key: "quote_usd",
      name: "Quote USD",
      type: "currency",
      options: { currency: "USD" },
    }),
    makeField({
      id: "f-margin",
      field_key: "gross_margin",
      name: "毛利率",
      type: "percent",
    }),
    makeField({ id: "f-notes", field_key: "notes", name: "Notes", type: "text" }),
  ];

  it("selects title, status, and bounded summary fields while respecting visibleFields", () => {
    const resolved = resolveGalleryFields(fields);
    assert.equal(resolved.titleField?.field_key, "product");
    assert.equal(resolved.statusField?.field_key, "stage");
    assert.deepEqual(
      resolved.summaryFields.map((f) => f.field_key),
      ["quote_usd", "gross_margin", "notes"],
    );

    const visibleSubset = resolveGalleryFields(fields, [fields[1]!, fields[3]!]);
    assert.equal(visibleSubset.titleField?.field_key, "product");
    assert.equal(visibleSubset.statusField, null);
    assert.deepEqual(
      visibleSubset.summaryFields.map((f) => f.field_key),
      ["quote_usd"],
    );
  });

  it("projects title fallback, localized status choice, anomaly badges, source counts, and hides empty fields", () => {
    const resolved = resolveGalleryFields(fields);

    const anomalyRec = makeRecord(
      "r-1",
      12,
      {
        product: "Brushless Motor X9",
        stage: "quoting",
        quote_usd: 480,
        gross_margin: 0.11,
        notes: "",
      },
      {
        cell_sources: {
          quote_usd: {
            rel_path: "quotes/rfq-12.pdf",
            page: 2,
            confidence: 0.92,
          },
        },
      },
    );

    const card = buildGalleryCardModel(anomalyRec, fields, resolved, "zh-CN");
    assert.equal(card.title, "Brushless Motor X9");
    assert.deepEqual(card.statusChoice, {
      value: "quoting",
      label: "报价中",
      color: "blue",
    });
    assert.equal(card.anomalyLevel, "critical");
    assert.equal(card.anomalyCount, 1);
    assert.equal(card.sourceCount, 1);
    assert.deepEqual(
      card.summaryItems.map((i) => i.field.field_key),
      ["quote_usd", "gross_margin"],
    );

    const fallbackRec = makeRecord("r-2", 42, { product: "" });
    const fallbackCard = buildGalleryCardModel(fallbackRec, fields, resolved, "en");
    assert.equal(fallbackCard.title, "#42");
    assert.equal(fallbackCard.statusChoice, null);
    assert.equal(fallbackCard.anomalyLevel, "none");
    assert.equal(fallbackCard.summaryItems.length, 0);
  });
});

describe("TablesGalleryView SSR & Phase 0 P0 structural guardrails", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      logLevel: "error",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders empty states and populated gallery cards cleanly in SSR", async () => {
    const [{ I18nProvider }, { TablesGalleryView }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/components/tables/TablesGalleryView.tsx") as Promise<
        typeof import("../components/tables/TablesGalleryView.tsx")
      >,
    ]);

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    const fields: TableField[] = [
      makeField({ id: "f1", field_key: "name", name: "Item", type: "text" }),
      makeField({
        id: "f2",
        field_key: "status",
        name: "Status",
        type: "single_select",
        options: { choices: [{ value: "open", label: "Open / 进行中", color: "teal" }] },
      }),
      makeField({ id: "f3", field_key: "gross_margin", name: "毛利率", type: "percent" }),
    ];

    const emptyHtml = wrap(
      React.createElement(TablesGalleryView, {
        fields,
        records: [],
        onOpenRecordDetail: () => {},
        onQuickAddRow: () => {},
      }),
    );
    assert.match(
      emptyHtml,
      /tables\.gallery\.emptyTitle|当前画册暂无记录|No cards in this gallery yet/,
    );
    assert.match(emptyHtml, /tables\.gallery\.newCard|新建卡片|New Card/);

    const filteredEmptyHtml = wrap(
      React.createElement(TablesGalleryView, {
        fields,
        records: [],
        hasActiveFilters: true,
        onOpenRecordDetail: () => {},
        onResetFilters: () => {},
      }),
    );
    assert.match(
      filteredEmptyHtml,
      /tables\.gallery\.emptyFilteredTitle|没有符合当前筛选条件的卡片|No cards match/,
    );

    const cardsHtml = wrap(
      React.createElement(TablesGalleryView, {
        fields,
        records: [
          makeRecord(
            "rec-g1",
            7,
            { name: "Solar Inverter Pro", status: "open", gross_margin: 0.12 },
            { cell_sources: { name: { rel_path: "spec.pdf", page: 1, confidence: 0.95 } } },
          ),
        ],
        onOpenRecordDetail: () => {},
        onQuickAddRow: () => {},
      }),
    );
    assert.match(cardsHtml, /data-gallery-card="rec-g1"/);
    assert.match(cardsHtml, /Solar Inverter Pro/);
    assert.match(cardsHtml, /#7/);
    assert.match(cardsHtml, /tables\.gallery\.criticalBadge|1 项严重异常|1 critical/);
    assert.match(cardsHtml, /tables\.gallery\.sourceCount|1 处溯源|1 source/);
  });

  it("verifies gallery wiring, grid cell memoization, and Tone UI / HCI guardrails", () => {
    const typesSrc = fs.readFileSync(path.join(WEB_ROOT, "src/types/tables.ts"), "utf8");
    assert.match(typesSrc, /"gallery"/, "TableViewKind must include gallery");

    const viewBarSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/TableViewBar.tsx"),
      "utf8",
    );
    assert.match(viewBarSrc, /ActiveTableViewMode[\s\S]*?"gallery"/);
    assert.match(viewBarSrc, /tables\.view\.gallery/);

    const workspaceSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/TablesWorkspaceBody.tsx"),
      "utf8",
    );
    assert.match(workspaceSrc, /lazy\(\(\)\s*=>[\s\S]*?TablesGalleryView/);
    assert.match(workspaceSrc, /viewMode\s*===\s*"gallery"\s*\?/);

    const spaceViewsSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/useTablesSpaceAndViews.ts"),
      "utf8",
    );
    assert.match(spaceViewsSrc, /view\.kind\s*===\s*"gallery"/);

    const gridCellSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/TablesGridCell.tsx"),
      "utf8",
    );
    assert.match(gridCellSrc, /export\s+const\s+TablesGridCell\s*=\s*memo\(/);

    const gridSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/TablesGrid.tsx"),
      "utf8",
    );
    assert.match(gridSrc, /selectionRange=\{isFocused\s*\?\s*selectionRange\s*:\s*null\}/);
    assert.equal(
      /onChangeEditingDraft=\{\(/.test(gridSrc),
      false,
      "TablesGrid must not allocate inline onChangeEditingDraft closures per cell",
    );
    assert.equal(
      /onCancelEditing=\{\(/.test(gridSrc),
      false,
      "TablesGrid must not allocate inline onCancelEditing closures per cell",
    );
    assert.equal(
      /onSetFocusedCell=\{\(/.test(gridSrc),
      false,
      "TablesGrid must not allocate inline onSetFocusedCell closures per cell",
    );

    const galleryFiles = [
      "src/components/tables/TablesGalleryView.tsx",
      "src/components/tables/table-gallery-utils.ts",
    ];
    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
    const forbiddenTransition = ["transition", "all"].join("-");
    const transitionAll = new RegExp(`\\b${forbiddenTransition}\\b`);
    const rawErr = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/;

    for (const rel of galleryFiles) {
      const content = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      const loc = content.split("\n").length;
      assert.ok(loc <= 1050, `${rel} exceeded LOC budget (${loc})`);
      assert.equal(hexPattern.test(content), false, `Found #hex in ${rel}`);
      assert.equal(transitionAll.test(content), false, `Found ${forbiddenTransition} in ${rel}`);
      assert.equal(content.includes("@radix-ui/"), false, `Found @radix-ui in ${rel}`);
      assert.equal(rawErr.test(content), false, `Found raw err.message in ${rel}`);
    }

    const pureHelper = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/table-gallery-utils.ts"),
      "utf8",
    );
    assert.equal(
      pureHelper.includes('"@/') || pureHelper.includes("'@/"),
      false,
      "table-gallery-utils.ts must stay free of @/ aliases",
    );
  });
});
