/**
 * Unit tests for canvasIntentEngine — slash command filtering, prompt mode
 * classification, and bilingual (zh-CN / en) natural-language canvas intents.
 */
import { describe, expect, test } from "nsh/test";
import type { CanvasLayout, CanvasSourcesResponse, TableSchema } from "../../lib/types";
import {
  classifyPromptMode,
  detectCanvasIntent,
  filterSlashCommands,
  SLASH_COMMANDS,
} from "./canvasIntentEngine";
import { createDefaultHomeLayout, getBuiltinWidgetSources } from "./defaults";

function buildFixtureLayout(): CanvasLayout {
  const base = createDefaultHomeLayout();
  return {
    ...base,
    widgets: [
      ...base.widgets,
      {
        id: "w-sales-table",
        source_id: "table.tbl-sales",
        title: "交付台账",
        icon: "table-2",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 0,
        y: 2,
        appearance: { surface: "default", density: "comfortable" },
        config: { table_id: "tbl-sales", chart_type: "bar" },
      },
    ],
  };
}

function buildFixtureSources(): CanvasSourcesResponse {
  const tables: TableSchema[] = [
    {
      id: "tbl-sales",
      space_id: "default",
      name: "交付台账",
      fields: [
        { key: "stage", name: "阶段", type: "select" },
        { key: "amount", name: "金额", type: "number" },
      ],
      updated_at: "2026-12-31T00:00:00Z",
    },
  ];
  return getBuiltinWidgetSources(tables);
}

describe("Slash Commands & Prompt Classification", () => {
  test("filterSlashCommands covers all 8 commands and filters by command, alias, and bilingual label", () => {
    expect(SLASH_COMMANDS.length).toBe(8);
    expect(filterSlashCommands("").length).toBe(8);
    expect(filterSlashCommands("/").length).toBe(8);

    expect(filterSlashCommands("/ed").map((s) => s.command)).toEqual(["/edit"]);
    expect(filterSlashCommands("/new").map((s) => s.command)).toEqual(["/new-page"]);
    expect(filterSlashCommands("专注").map((s) => s.command)).toEqual(["/focus"]);
    expect(filterSlashCommands("知识").map((s) => s.command)).toEqual(["/knowledge"]);
    expect(filterSlashCommands("撤销").map((s) => s.command)).toEqual(["/undo"]);
    expect(filterSlashCommands("紧致").map((s) => s.command)).toEqual(["/compact"]);
    expect(filterSlashCommands("/nonexistent-xyz")).toEqual([]);
  });

  test("classifyPromptMode distinguishes slash, canvas, and ai prompts", () => {
    const layout = buildFixtureLayout();
    const sources = buildFixtureSources();

    expect(classifyPromptMode("", layout, sources)).toBe("ai");
    expect(classifyPromptMode("/edit", layout, sources)).toBe("slash");
    expect(classifyPromptMode("/focus", layout, sources)).toBe("slash");
    expect(classifyPromptMode("把日程改成 2x2", layout, sources)).toBe("canvas");
    expect(classifyPromptMode("把倒计时改名为发版冲刺", layout, sources)).toBe("canvas");
    expect(classifyPromptMode("总结本周研发进展", layout, sources)).toBe("ai");
  });

  test("detectCanvasIntent executes all 8 slash commands cleanly", () => {
    const layout = buildFixtureLayout();
    const sources = buildFixtureSources();

    expect(detectCanvasIntent("/edit", layout, sources)).toEqual({
      kind: "action",
      action: "toggle_edit",
    });
    expect(detectCanvasIntent("/add", layout, sources)).toEqual({
      kind: "action",
      action: "open_gallery",
    });
    expect(detectCanvasIntent("/undo", layout, sources)).toEqual({
      kind: "action",
      action: "undo",
    });
    expect(detectCanvasIntent("/new-page", layout, sources)).toEqual({
      kind: "action",
      action: "new_canvas",
    });

    const focusRes = detectCanvasIntent("/focus", layout, sources);
    expect(focusRes?.kind).toBe("action");
    if (focusRes?.kind === "action") {
      expect(focusRes.action).toBe("apply_template");
      expect(focusRes.templateId).toBe("focus");
    }

    const kbRes = detectCanvasIntent("/knowledge", layout, sources);
    expect(kbRes?.kind).toBe("action");
    if (kbRes?.kind === "action") {
      expect(kbRes.action).toBe("apply_template");
      expect(kbRes.templateId).toBe("knowledge");
    }

    const compactRes = detectCanvasIntent("/compact", layout, sources);
    expect(compactRes?.kind).toBe("layout");

    const resetRes = detectCanvasIntent("/reset", layout, sources);
    expect(resetRes?.kind).toBe("layout");

    expect(detectCanvasIntent("/unknown-cmd", layout, sources)).toBeNull();
  });
});

describe("Bilingual Natural-Language Canvas Intents", () => {
  test("handles reset, appearance flip, and chart type switching", () => {
    const layout = buildFixtureLayout();
    const sources = buildFixtureSources();

    const resetZh = detectCanvasIntent("恢复默认主页", layout, sources);
    expect(resetZh?.kind).toBe("layout");

    const resetEn = detectCanvasIntent("reset home layout", layout, sources);
    expect(resetEn?.kind).toBe("layout");

    const surfaceZh = detectCanvasIntent("把倒计时改为普通底色", layout, sources);
    expect(surfaceZh?.kind).toBe("layout");
    if (surfaceZh?.kind === "layout") {
      const cd = surfaceZh.nextLayout.widgets.find((w) => w.source_id === "builtin.countdown");
      expect(cd?.appearance?.surface).toBe("default");
    }

    const surfaceEn = detectCanvasIntent("make recent chats inverted", layout, sources);
    expect(surfaceEn?.kind).toBe("layout");
    if (surfaceEn?.kind === "layout") {
      const chats = surfaceEn.nextLayout.widgets.find((w) => w.source_id === "builtin.recent_chats");
      expect(chats?.appearance?.surface).toBe("inverted");
    }

    const chartZh = detectCanvasIntent("把交付台账改成折线图", layout, sources);
    expect(chartZh?.kind).toBe("layout");
    if (chartZh?.kind === "layout") {
      const tbl = chartZh.nextLayout.widgets.find((w) => w.id === "w-sales-table");
      expect(tbl?.config?.chart_type).toBe("line");
    }

    const chartEn = detectCanvasIntent("switch 交付台账 to donut chart", layout, sources);
    expect(chartEn?.kind).toBe("layout");
    if (chartEn?.kind === "layout") {
      const tbl = chartEn.nextLayout.widgets.find((w) => w.id === "w-sales-table");
      expect(tbl?.config?.chart_type).toBe("donut");
    }
  });

  test("handles resizing, renaming, density toggling, and auto-compacting", () => {
    const layout = buildFixtureLayout();
    const sources = buildFixtureSources();

    // Resize zh & en
    const resizeZh = detectCanvasIntent("把日程改成 2x2", layout, sources);
    expect(resizeZh?.kind).toBe("layout");
    if (resizeZh?.kind === "layout") {
      const cal = resizeZh.nextLayout.widgets.find((w) => w.id === "w-calendar-schedule");
      expect(cal?.size).toBe("2x2");
    }

    const resizeEn = detectCanvasIntent("resize countdown to 2x1", layout, sources);
    expect(resizeEn?.kind).toBe("layout");
    if (resizeEn?.kind === "layout") {
      const cd = resizeEn.nextLayout.widgets.find((w) => w.id === "w-countdown");
      expect(cd?.size).toBe("2x1");
    }

    // Rename zh & en
    const renameZh = detectCanvasIntent("把倒计时改名为发版冲刺", layout, sources);
    expect(renameZh?.kind).toBe("layout");
    if (renameZh?.kind === "layout") {
      const cd = renameZh.nextLayout.widgets.find((w) => w.id === "w-countdown");
      expect(cd?.title).toBe("发版冲刺");
    }

    const renameEn = detectCanvasIntent('rename countdown to "Launch Sprint"', layout, sources);
    expect(renameEn?.kind).toBe("layout");
    if (renameEn?.kind === "layout") {
      const cd = renameEn.nextLayout.widgets.find((w) => w.id === "w-countdown");
      expect(cd?.title).toBe("Launch Sprint");
    }

    // Density toggle (global & targeted)
    const densityAllZh = detectCanvasIntent("全部切换紧凑模式", layout, sources);
    expect(densityAllZh?.kind).toBe("layout");
    if (densityAllZh?.kind === "layout") {
      expect(
        densityAllZh.nextLayout.widgets.every((w) => w.appearance?.density === "compact"),
      ).toBe(true);
    }

    const densitySingleEn = detectCanvasIntent("switch countdown to comfortable density", layout, sources);
    expect(densitySingleEn?.kind).toBe("layout");
    if (densitySingleEn?.kind === "layout") {
      const cd = densitySingleEn.nextLayout.widgets.find((w) => w.id === "w-countdown");
      expect(cd?.appearance?.density).toBe("comfortable");
    }

    // Auto-compact scattered layout
    const scattered: CanvasLayout = {
      version: 1,
      columns: 4,
      widgets: [
        { id: "a", source_id: "builtin.recent_docs", title: "最近文档", size: "1x1", x: 2, y: 3 },
        { id: "b", source_id: "builtin.countdown", title: "倒计时", size: "1x1", x: 3, y: 5 },
      ],
    };
    const compactZh = detectCanvasIntent("整理桌面布局", scattered, sources);
    expect(compactZh?.kind).toBe("layout");
    if (compactZh?.kind === "layout") {
      expect(compactZh.nextLayout.widgets[0]).toMatchObject({ id: "a", x: 0, y: 0 });
      expect(compactZh.nextLayout.widgets[1]).toMatchObject({ id: "b", x: 1, y: 0 });
    }
  });

  test("handles moving, adding, removing widgets and ignores non-canvas AI prompts", () => {
    const layout = buildFixtureLayout();
    const sources = buildFixtureSources();

    const moved = detectCanvasIntent("把倒计时放到右上角", layout, sources);
    expect(moved?.kind).toBe("layout");
    if (moved?.kind === "layout") {
      const cd = moved.nextLayout.widgets.find((w) => w.id === "w-countdown");
      expect(cd?.x).toBe(3);
      expect(cd?.y).toBe(0);
    }

    const removed = detectCanvasIntent("移除倒计时", layout, sources);
    expect(removed?.kind).toBe("layout");
    if (removed?.kind === "layout") {
      expect(removed.nextLayout.widgets.some((w) => w.id === "w-countdown")).toBe(false);
    }

    const addedZh = detectCanvasIntent("添加一个待办清单", layout, sources);
    expect(addedZh?.kind).toBe("layout");
    if (addedZh?.kind === "layout") {
      expect(addedZh.nextLayout.widgets.some((w) => w.source_id === "builtin.checklist")).toBe(true);
    }

    const addedEn = detectCanvasIntent("add workspace stats", layout, sources);
    expect(addedEn?.kind).toBe("layout");
    if (addedEn?.kind === "layout") {
      expect(addedEn.nextLayout.widgets.some((w) => w.source_id === "builtin.workspace_stats")).toBe(
        true,
      );
    }

    expect(detectCanvasIntent("帮我写一份季度复盘大纲", layout, sources)).toBeNull();
    expect(detectCanvasIntent("Summarize this week's engineering progress", layout, sources)).toBeNull();
  });
});
