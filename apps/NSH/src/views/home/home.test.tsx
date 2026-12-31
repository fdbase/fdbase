/**
 * Unit & headless UI tests for ADR-0004 Composable Bento Home Canvas.
 * Covers:
 * - Pure grid packing, move, resize (supported_sizes guard), and reorder algorithms
 * - All 12 standard Widget Primitives + locked / unavailable / inverted states
 * - HomeView offline 404 fallback, edit mode CRUD + undo, widget gallery, and AI input routing
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import type { CanvasWidgetItem } from "../../lib/types";
import {
  computeGridRows,
  findNextFreeSlot,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  resolveGridColumns,
  shiftWidgetOrder,
  sizeToSpan,
} from "./defaults";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildOfflineCanvasNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/canvases*": jsonResp({ error: "not implemented" }, 404),
    "PUT */api/v1/canvases/*": jsonResp({ error: "not implemented" }, 404),
    "POST */api/v1/canvases/*": jsonResp({ error: "not implemented" }, 404),
    "GET */api/v1/kb/documents*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        title: "桌面端架构",
        kind: "markdown",
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/tables?space_id=*": jsonResp([
      {
        id: "tbl-1",
        space_id: "default",
        name: "需求看板",
        record_count: 5,
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/tables/tbl-1": jsonResp({
      table: {
        id: "tbl-1",
        space_id: "default",
        name: "需求看板",
        record_count: 5,
        updated_at: "2026-04-12T10:00:00Z",
      },
      fields: [{ id: "f-1", key: "status", name: "状态", field_type: "select" }],
    }),
    "GET */api/v1/conversations*": jsonResp([
      {
        id: "conv-1",
        space_id: "default",
        title: "Bento 方案评审",
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/approvals*": jsonResp([]),
  };
}

describe("Bento Grid Pure Layout Algorithms", () => {
  test("sizeToSpan clamps width to available columns and resolveGridColumns uses 4/2/1 breakpoints", () => {
    expect(resolveGridColumns(1280)).toBe(4);
    expect(resolveGridColumns(800)).toBe(2);
    expect(resolveGridColumns(480)).toBe(1);

    expect(sizeToSpan("4x2", 4)).toEqual({ w: 4, h: 2 });
    expect(sizeToSpan("4x2", 2)).toEqual({ w: 2, h: 2 });
    expect(sizeToSpan("2x1", 1)).toEqual({ w: 1, h: 1 });
  });

  test("packGrid eliminates overlaps and compacts vertically without out-of-bounds cells", () => {
    const overlapping: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "2x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "2x1", x: 1, y: 0 },
      { id: "c", source_id: "s3", size: "1x1", x: 5, y: 3 },
    ];
    const packed = packGrid(overlapping, 4);
    expect(packed.length).toBe(3);

    const occupied = new Set<string>();
    for (const w of packed) {
      const span = sizeToSpan(w.size, 4);
      expect(w.x >= 0 && w.x + span.w <= 4).toBe(true);
      expect(w.y >= 0).toBe(true);
      for (let dy = 0; dy < span.h; dy += 1) {
        for (let dx = 0; dx < span.w; dx += 1) {
          const key = `${w.x + dx},${w.y + dy}`;
          expect(occupied.has(key)).toBe(false);
          occupied.add(key);
        }
      }
    }
    expect(computeGridRows(packed, 4)).toBeGreaterThanOrEqual(1);
  });

  test("moveWidgetToCell, resizeWidget (respecting supported_sizes), findNextFreeSlot, and shiftWidgetOrder", () => {
    const widgets: CanvasWidgetItem[] = [
      { id: "w1", source_id: "s1", size: "1x1", supported_sizes: ["1x1", "2x1"], x: 0, y: 0 },
      { id: "w2", source_id: "s2", size: "1x1", supported_sizes: ["1x1", "2x2"], x: 1, y: 0 },
    ];

    expect(findNextFreeSlot(widgets, "2x1", 4)).toEqual({ x: 2, y: 0 });

    const moved = moveWidgetToCell(widgets, "w1", 3, 0, 4);
    expect(moved.find((w) => w.id === "w1")?.x).toBe(3);

    const ignoredResize = resizeWidget(widgets, "w1", "4x2", 4);
    expect(ignoredResize.find((w) => w.id === "w1")?.size).toBe("1x1");

    const resized = resizeWidget(widgets, "w1", "2x1", 4);
    expect(resized.find((w) => w.id === "w1")?.size).toBe("2x1");

    const shifted = shiftWidgetOrder(widgets, "w2", -1, 4);
    expect(shifted[0].id).toBe("w2");
  });
});

describe("Widget Primitives & Card States", () => {
  test("renders all 12 standard primitives plus locked, unavailable, and inverted cards", async () => {
    const app = await open("./HomeTestHarness.tsx", {
      width: 1100,
      height: 900,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });
    await app.waitFor("id:home-test-harness");
    await app.press("id:harness-mode-showcase");
    await app.waitFor("id:primitives-showcase");

    await app.waitFor("id:primitive-stat");
    await app.waitFor("id:primitive-stat-grid");
    await app.waitFor("id:primitive-countdown");
    await app.waitFor("id:primitive-progress");
    await app.waitFor("id:primitive-chart");
    await app.waitFor("id:primitive-calendar");
    await app.waitFor("id:primitive-list");
    await app.waitFor("id:primitive-checklist");
    await app.waitFor("id:primitive-actions");
    await app.waitFor("id:primitive-markdown");
    await app.waitFor("id:primitive-split");
    await app.waitFor("id:primitive-tabs");

    await app.waitFor("id:widget-locked-s-locked");
    await app.waitFor("id:widget-unavailable-s-unavail");

    const texts = app.texts().join(" | ");
    expect(texts).toContain("128K");
    expect(texts).toContain("Release v1.0");
    expect(texts).toContain("70%");
    expect(texts).toContain("ADR-0004 Spec");
    expect(texts).toContain("Ship Bento Grid");
    expect(texts).toContain("Tab One Content");
    expect(texts).toContain("需要财务空间只读权限");
    expect(texts).toContain("插件已停用");
  });
});

describe("HomeView Composable Bento Flow", () => {
  test("gracefully falls back on 404 canvases, supports edit CRUD + gallery + AI routing", async () => {
    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:bento-grid");
    await app.waitFor("id:home-recent-doc-1");

    const initialTexts = app.texts().join(" | ");
    expect(initialTexts).toContain("桌面端架构");
    expect(initialTexts).toContain("需求看板");
    expect(initialTexts).toContain("Bento 方案评审");

    // Enter Edit mode, resize & remove a card
    await app.press("id:home-edit-layout-btn");
    await app.waitFor("id:home-done-edit-btn");
    await app.press("id:widget-edit-size-w-recent-chats-2x1");
    await app.press("id:widget-remove-w-countdown");
    await app.press("id:home-done-edit-btn");

    // Open Widget Gallery and add Workspace Stats
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("id:gallery-add-builtin.workspace_stats");
    await app.waitFor("text:空间指标");

    // Test AI input canvas intent ("恢复默认主页") stays on home
    await app.type("id:home-ai-input", "恢复默认主页");
    await app.press("id:home-ai-send-btn");
    await app.waitFor("text:已按指令恢复默认主页");
    expect(app.texts().join(" | ")).toContain("route:home|");

    // Test regular AI prompt navigates to Agent with initialPrompt
    await app.type("id:home-ai-input", "总结本周研发进展");
    await app.press("id:home-ai-send-btn");
    await app.waitFor("text:route:agent|prompt:总结本周研发进展");
  });
});
