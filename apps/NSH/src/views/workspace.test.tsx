/**
 * Headless unit & UI integration tests for FDBase Knowledge & Data Workbench views.
 * Exercises real `/api/v1/*` OpenAPI endpoints via `nsh/test` `network` stubs (zero production seed data).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { en } from "../lib/i18n/locales/en";
import { zhCN } from "../lib/i18n/locales/zh-CN";
import type { KbNode, TableRecord, TableSchema, WorkspaceNode } from "../lib/types";
import {
  buildKbTreeItems,
  buildRecordMarkdownProjection,
  buildWorkspaceTreeItems,
  computeTableAggregations,
  detectCodeLanguage,
  detectFilePreviewKind,
  extractMarkdownHeadings,
  extractWikiLinks,
  filterWorkspaceNodes,
  findBacklinks,
  formatCellValue,
  groupRecordsByCalendar,
  groupRecordsByKanban,
  parseRelationLinks,
  sortAndFilterRecords,
  synthesizeWorkspaceNodesFromFallback,
} from "./workspace/workspaceData";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildTestNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/kb/folders*": jsonResp([
      {
        id: "fld-1",
        space_id: "default",
        parent_id: null,
        name: "架构设计",
        updated_at: "2026-04-02T09:00:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents?space_id=*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        folder_id: "fld-1",
        title: "桌面端设计",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "# 桌面端设计\n\n参考 [[视觉规范]]。\n\n## 核心目标\n\n极简高效。",
        size_bytes: 120,
        updated_at: "2026-04-02T10:00:00.000Z",
      },
      {
        id: "doc-2",
        space_id: "default",
        folder_id: "fld-1",
        title: "视觉规范",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "# 视觉规范\n\n来自 [[桌面端设计]] 的引用。",
        size_bytes: 90,
        updated_at: "2026-04-02T08:00:00.000Z",
      },
      {
        id: "file-1",
        space_id: "default",
        folder_id: null,
        title: "notes.md",
        kind: "file",
        mime_type: "text/markdown",
        content_md: "# 发布说明\n\n测试文件内容。",
        size_bytes: 420,
        updated_at: "2026-04-02T07:00:00.000Z",
      },
      {
        id: "img-1",
        space_id: "default",
        folder_id: null,
        title: "diagram.png",
        kind: "file",
        mime_type: "image/png",
        size_bytes: 68,
        updated_at: "2026-04-02T06:30:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents/img-1/download": {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-disposition": 'attachment; filename="diagram.png"',
      },
      body: "PNGDATA",
    },
    "GET */api/v1/kb/documents/file-1/download": {
      status: 200,
      headers: {
        "content-type": "text/markdown",
        "content-disposition": 'attachment; filename="notes.md"',
      },
      body: "# 发布说明\n\n测试文件内容。",
    },
    "GET */api/v1/kb/documents/doc-1": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: "fld-1",
      title: "桌面端设计",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 桌面端设计\n\n参考 [[视觉规范]]。\n\n## 核心目标\n\n极简高效。",
      size_bytes: 120,
      updated_at: "2026-04-02T10:00:00.000Z",
    }),
    "GET */api/v1/tables?space_id=*": jsonResp([
      {
        id: "tbl-1",
        space_id: "default",
        slug: "tasks",
        name: "任务表",
        record_count: 2,
        field_count: 4,
        updated_at: "2026-04-02T09:30:00.000Z",
      },
    ]),
    "GET */api/v1/tables/tbl-1": jsonResp({
      table: {
        id: "tbl-1",
        space_id: "default",
        slug: "tasks",
        name: "任务表",
        record_count: 2,
        field_count: 4,
        updated_at: "2026-04-02T09:30:00.000Z",
      },
      fields: [
        { id: "f-1", key: "title", name: "任务", field_type: "text", width_px: 220 },
        {
          id: "f-2",
          key: "status",
          name: "状态",
          field_type: "select",
          width_px: 130,
          options_json: { options: ["待办", "进行中", "已完成"] },
        },
        { id: "f-3", key: "due_date", name: "截止日期", field_type: "date", width_px: 140 },
        { id: "f-4", key: "points", name: "工时", field_type: "number", width_px: 110 },
        { id: "f-5", key: "done", name: "完成", field_type: "boolean", width_px: 90 },
        {
          id: "f-6",
          key: "spec",
          name: "关联文档",
          field_type: "text",
          width_px: 160,
          options_json: { semantic_type: "relation" },
        },
      ],
    }),
    "GET */api/v1/tables/tbl-1/records/rec-1/markdown": jsonResp({
      record_id: "rec-1",
      filename: "rec-1.md",
      source_uri: "fdb://default/tables/tbl-1/records/rec-1",
      markdown: "---\ntitle: 对齐 Codync 壳层\n---\n\n清理冗余文案并接入真实接口。\n",
    }),
    "GET */api/v1/tables/tbl-1/export/obsidian": jsonResp({
      table_id: "tbl-1",
      table_slug: "tasks",
      table_name: "任务表",
      files: [
        {
          record_id: "rec-1",
          filename: "rec-1.md",
          source_uri: "fdb://default/tables/tbl-1/records/rec-1",
          markdown: "---\ntitle: 对齐 Codync 壳层\n---\n\n清理冗余文案并接入真实接口。\n",
        },
      ],
    }),
    "GET */api/v1/tables/tbl-1/records*": jsonResp({
      records: [
        {
          id: "rec-1",
          table_id: "tbl-1",
          data: {
            title: "对齐 Codync 壳层",
            status: "进行中",
            due_date: "2026-04-05",
            points: 4,
            done: true,
            spec: "桌面端设计|fdb://default/page/doc-1",
          },
          body_markdown: "清理冗余文案并接入真实接口。",
          updated_at: "2026-04-02T09:00:00.000Z",
        },
        {
          id: "rec-2",
          table_id: "tbl-1",
          data: {
            title: "验收本地 PG17 自动启动",
            status: "待办",
            due_date: "2026-04-06",
            points: 2,
            done: false,
            spec: "",
          },
          body_markdown: "",
          updated_at: "2026-04-02T08:00:00.000Z",
        },
      ],
      total: 2,
    }),
    "PATCH */api/v1/tables/tbl-1": jsonResp({
      id: "tbl-1",
      space_id: "default",
      slug: "tasks",
      name: "迭代任务表",
      record_count: 2,
      field_count: 4,
      updated_at: "2026-04-02T10:20:00.000Z",
    }),
    "DELETE */api/v1/tables/tbl-1": { status: 204, body: "" },
    "PATCH */api/v1/tables/tbl-1/records/rec-1": jsonResp({
      id: "rec-1",
      table_id: "tbl-1",
      data: {
        title: "对齐 Codync 壳层",
        status: "已完成",
        due_date: "2026-04-05",
        points: 10,
        done: false,
        spec: "桌面端设计|fdb://default/page/doc-1",
      },
      body_markdown: "清理冗余文案并接入真实接口。",
      updated_at: "2026-04-02T10:15:00.000Z",
    }),
    "GET */api/v1/conversations*": jsonResp([
      {
        id: "conv-1",
        space_id: "default",
        title: "桌面端架构对齐",
        updated_at: "2026-04-02T10:05:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/memory*": jsonResp([
      {
        id: "mem-1",
        space_id: "default",
        kind: "decision",
        content: "全面使用原生 NSH 桌面架构。",
        source_uri: "fdb://default/kb/doc-1",
        source_label: "桌面端设计",
        tags: ["pinned"],
        updated_at: "2026-04-02T09:00:00.000Z",
      },
      {
        id: "mem-2",
        space_id: "default",
        kind: "fact",
        content: "便携 PG17 包含 6 个核心可执行文件。",
        source_uri: "fdb://default/docs/adr-0003",
        source_label: "ADR-0003",
        tags: [],
        updated_at: "2026-04-01T15:00:00.000Z",
      },
    ]),
    "PATCH */api/v1/spaces/default/memory/mem-2": jsonResp({
      id: "mem-2",
      space_id: "default",
      kind: "fact",
      content: "便携 PG17 包含 6 个核心可执行文件。",
      source_uri: "fdb://default/docs/adr-0003",
      source_label: "ADR-0003",
      pinned: true,
      tags: ["pinned"],
      updated_at: "2026-04-02T10:30:00.000Z",
    }),
    "DELETE */api/v1/spaces/default/memory/*": jsonResp({ forgotten: true }),
  };
}

describe("workspaceData pure helpers", () => {
  test("extracts headings and WikiLinks while ignoring fenced code blocks", () => {
    const md = [
      "# 主标题",
      "参考 [[视觉规范]] 和 [[每周节奏|节奏]]。",
      "```md",
      "# 代码块中的假标题",
      "```",
      "## 第二节",
      "### 子节",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    expect(headings.map((h) => `${h.level}:${h.text}`)).toEqual([
      "1:主标题",
      "2:第二节",
      "3:子节",
    ]);
    expect(extractWikiLinks(md)).toEqual(["视觉规范", "每周节奏"]);
  });

  test("finds backlinks and builds hierarchical KB tree", () => {
    const nodes: KbNode[] = [
      { id: "f1", space_id: "s1", parent_id: null, title: "目录", kind: "folder", updated_at: "2026-04-02T00:00:00Z" },
      { id: "p1", space_id: "s1", parent_id: "f1", title: "总览", kind: "page", content_markdown: "参见 [[规范]]", updated_at: "2026-04-02T00:00:00Z" },
      { id: "p2", space_id: "s1", parent_id: "f1", title: "规范", kind: "page", content_markdown: "# 规范", updated_at: "2026-04-02T00:00:00Z" },
    ];
    const backlinks = findBacklinks(nodes, "规范", "p2");
    expect(backlinks.length).toBe(1);
    expect(backlinks[0].pageId).toBe("p1");

    const tree = buildKbTreeItems(nodes, ["folder", "page"]);
    expect(tree.length).toBe(1);
    expect(tree[0].id).toBe("f1");
    expect((tree[0].children ?? []).length).toBe(2);
  });

  test("sorts, filters, groups tables into Kanban/Calendar, and projects Obsidian Markdown", () => {
    const table: TableSchema = {
      id: "t1",
      space_id: "s1",
      name: "任务表",
      updated_at: "2026-04-02T00:00:00Z",
      fields: [
        { key: "title", name: "任务", type: "text" },
        { key: "status", name: "状态", type: "select", options: ["待办", "进行中"] },
        { key: "due_date", name: "截止", type: "date" },
        { key: "points", name: "工时", type: "number" },
      ],
    };
    const recs: TableRecord[] = [
      { id: "r1", table_id: "t1", cells: { title: "A", status: "进行中", due_date: "2026-04-05", points: 3 }, body_markdown: "正文A", updated_at: "2026-04-02T00:00:00Z" },
      { id: "r2", table_id: "t1", cells: { title: "B", status: "待办", due_date: "2026-04-06", points: 8 }, body_markdown: "", updated_at: "2026-04-02T00:00:00Z" },
    ];

    const filtered = sortAndFilterRecords(recs, table.fields, { filterField: "status", filterValue: "进行中" });
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe("r1");

    const sortedDesc = sortAndFilterRecords(recs, table.fields, { sortKey: "points", sortDirection: "descending" });
    expect(sortedDesc[0].id).toBe("r2");

    expect(groupRecordsByKanban(table.fields, recs).columns.length).toBe(2);
    expect(groupRecordsByCalendar(table.fields, recs).groups.length).toBe(2);

    const md = buildRecordMarkdownProjection(table, recs[0]);
    expect(md).toContain("fdb://s1/tables/t1/records/r1");
    expect(md).toContain("正文A");
  });

  test("classifies file preview kinds and code languages", () => {
    expect(detectFilePreviewKind("notes.md")).toBe("markdown");
    expect(detectFilePreviewKind("main.rs")).toBe("code");
    expect(detectCodeLanguage("main.rs")).toBe("rust");
    expect(detectFilePreviewKind("diagram.png")).toBe("image");
    expect(detectFilePreviewKind("archive.bin")).toBe("binary");
  });

  test("synthesizes fallback unified workspace tree, filters by kind & disabled plugins, and builds mixed nesting", () => {
    const kbNodes: KbNode[] = [
      { id: "fld-1", space_id: "sp-1", parent_id: null, title: "产品规划", kind: "folder", updated_at: "2026-04-02T00:00:00Z" },
      { id: "doc-1", space_id: "sp-1", parent_id: "fld-1", title: "路线图", kind: "page", updated_at: "2026-04-02T00:00:00Z" },
      { id: "file-1", space_id: "sp-1", parent_id: null, title: "spec.pdf", kind: "file", updated_at: "2026-04-02T00:00:00Z" },
    ];
    const tables: TableSchema[] = [
      { id: "tbl-1", space_id: "sp-1", name: "任务看板", fields: [], updated_at: "2026-04-02T00:00:00Z" },
    ];

    const fallback = synthesizeWorkspaceNodesFromFallback("sp-1", kbNodes, tables);
    expect(fallback.length).toBe(4);
    expect(fallback.some((n) => n.node_kind === "table" && n.provider_plugin === "core.tables")).toBe(true);

    // Filtering by page preserves ancestor folder
    const onlyPages = filterWorkspaceNodes(fallback, { kindFilter: "page" });
    expect(onlyPages.map((n) => n.node_kind).sort()).toEqual(["folder", "page"]);

    // Disabling core.tables hides table nodes completely
    const withoutTables = filterWorkspaceNodes(fallback, {
      kindFilter: "all",
      disabledPlugins: new Set(["core.tables"]),
    });
    expect(withoutTables.some((n) => n.node_kind === "table")).toBe(false);

    // Mixed nesting: Table nested under Page
    const mixed: WorkspaceNode[] = [
      {
        id: "wn-page",
        space_id: "sp-1",
        parent_id: null,
        position: 100,
        provider_plugin: "core.kb",
        node_kind: "page",
        target_uri: "fdb://sp-1/page/doc-1",
        title_cache: "Q1 总览",
        is_pinned: true,
        updated_at: "2026-04-02T00:00:00Z",
      },
      {
        id: "wn-table",
        space_id: "sp-1",
        parent_id: "wn-page",
        position: 200,
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: "fdb://sp-1/table/tbl-1",
        title_cache: "里程碑表",
        is_pinned: false,
        updated_at: "2026-04-02T00:00:00Z",
      },
    ];
    const tree = buildWorkspaceTreeItems(mixed);
    expect(tree.length).toBe(1);
    expect(tree[0].id).toBe("wn-page");
    expect((tree[0].children ?? []).map((c) => c.id)).toEqual(["wn-table"]);
  });

  test("computes Grid column aggregations and parses Relation cell links", () => {
    const fields: TableSchema["fields"] = [
      { key: "title", name: "任务", type: "text" },
      { key: "points", name: "工时", type: "number" },
      { key: "done", name: "完成", type: "boolean" },
      { key: "spec", name: "关联", type: "relation" },
    ];
    const recs: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        cells: { title: "A", points: 4, done: true, spec: "桌面端设计|fdb://default/page/doc-1" },
        updated_at: "2026-04-02T00:00:00Z",
      },
      {
        id: "r2",
        table_id: "t1",
        cells: { title: "B", points: 2, done: false, spec: "[[架构规范]]" },
        updated_at: "2026-04-02T00:00:00Z",
      },
    ];
    const aggs = computeTableAggregations(fields, recs);
    expect(aggs.length).toBe(2);
    expect(aggs[0]).toEqual({
      fieldKey: "points",
      fieldName: "工时",
      kind: "number",
      count: 2,
      sum: 6,
      avg: 3,
    });
    expect(aggs[1]).toEqual({
      fieldKey: "done",
      fieldName: "完成",
      kind: "boolean",
      checked: 1,
      total: 2,
    });

    const parsed1 = parseRelationLinks(recs[0].cells.spec);
    expect(parsed1).toEqual([
      { label: "桌面端设计", uri: "fdb://default/page/doc-1", raw: "桌面端设计|fdb://default/page/doc-1" },
    ]);
    expect(formatCellValue(fields[3], recs[1].cells.spec)).toBe("架构规范");
  });

  test("enforces 100% i18n key and placeholder parity between zh-CN and en", () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(zhKeys);

    const extractPlaceholders = (text: string) =>
      Array.from(text.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();

    for (const key of zhKeys as (keyof typeof zhCN)[]) {
      expect(zhCN[key].trim().length).toBeGreaterThan(0);
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(en[key])).toEqual(extractPlaceholders(zhCN[key]));
    }
  });
});

describe("Knowledge & Data Workbench views (headless UI against real API contracts)", () => {
  test("HomeView renders real recent docs, tables, conversations, and opens create dialog", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.waitFor("id:home-view");
    await app.waitFor("id:home-recent-doc-1");
    expect(app.texts()).toContain("桌面端设计");
    expect(app.texts()).toContain("任务表");
    expect(app.texts()).toContain("桌面端架构对齐");

    await app.press("id:home-create-page-btn");
    await app.waitFor("id:home-create-page-dialog");
  });

  test("HomeView surfaces real API fetch errors instead of swallowing them", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/kb/documents*": jsonResp({ error: "workspace storage offline" }, 500),
        "GET */api/v1/tables*": jsonResp({ error: "workspace storage offline" }, 500),
        "GET */api/v1/conversations*": jsonResp({ error: "workspace storage offline" }, 500),
      },
    });
    await app.waitFor("id:home-view");
    await app.waitFor("text:workspace storage offline");
    expect(app.texts()).toContain("重试");
  });

  test("PagesView loads real KB tree, starts clean (已保存), toggles search, and opens Outline/Backlinks", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-pages");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:page-editor-canvas");
    await app.waitFor("id:pages-rich-editor");
    expect(app.count("id:pages-sidebar")).toBe(0);
    expect(app.texts()).toContain("已保存");

    await app.press("id:workspace-search-toggle");
    await app.waitFor("id:workspace-tree-search");

    await app.press("id:pages-outline-btn");
    await app.waitFor("id:pages-outline-section");
    await app.waitFor("id:pages-backlinks-section");
  });

  test("TablesView switches across 4 views, moves Kanban card status, and opens Row-as-Page sheet", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-view");
    await app.waitFor("id:tables-grid-view");

    await app.press("id:tables-view-tab-kanban");
    await app.waitFor("id:tables-kanban-view");
    await app.press("id:tables-kanban-move-rec-1-已完成");

    await app.press("id:tables-view-tab-gallery");
    await app.waitFor("id:tables-gallery-view");

    await app.press("id:tables-view-tab-calendar");
    await app.waitFor("id:tables-calendar-view");

    await app.press("id:tables-calendar-row-rec-1");
    await app.waitFor("id:tables-row-sheet-body");
    await app.waitFor("id:tables-row-rich-editor");

    await app.press("id:tables-row-copy-md");
    await app.waitFor("text:已复制 Obsidian Markdown");
  });

  test("TablesView supports table rename, delete, and Obsidian bundle export", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-active-name");

    await app.press("id:tables-export-obsidian-btn");
    await app.waitFor("text:已复制 1 篇 Obsidian Markdown");

    await app.press("id:tables-rename-table-btn");
    await app.waitFor("id:tables-rename-table-dialog");
    await app.press("id:tables-confirm-rename-table");
    await app.waitFor("text:迭代任务表");

    await app.press("id:tables-delete-table-btn");
    await app.waitFor("id:tables-delete-table-dialog");
    await app.press("id:tables-confirm-delete-table");
    await app.waitFor("text:还没有数据表");
  });

  test("FilesView toggles list/grid and switches between Space and Local workspace faces", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-files");
    await app.waitFor("id:files-view");
    await app.waitFor("id:files-item-file-1");

    await app.press("id:files-layout-grid");
    await app.waitFor("id:files-grid-container");

    // Authenticated space image preview & download
    await app.press("id:files-item-img-1");
    await app.waitFor("id:files-preview-image");
    await app.press("id:files-download-btn");
    await app.waitFor("text:下载: diagram.png");

    await app.press("id:files-face-local");
    await app.waitFor("id:files-item-local:guide.md");
    await app.press("id:files-item-local:guide.md");
    await app.waitFor("id:files-preview-markdown");
  });

  test("MemoryView filters by category, persists pin toggle, clicks fdb:// URI, and restores deleted entry via Undo toast", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-memory");
    await app.waitFor("id:memory-view");
    await app.waitFor("id:memory-entry-mem-1");

    await app.press("id:memory-cat-decision");
    expect(app.texts()).toContain("全面使用原生 NSH 桌面架构。");

    await app.press("id:memory-cat-all");
    await app.waitFor("id:memory-entry-mem-2");
    await app.press("id:memory-pin-mem-2");
    await app.waitFor("text:取消置顶");

    await app.press("id:memory-delete-mem-2");
    await app.waitFor("text:已删除记忆");
    await app.waitFor("text:撤销");
    await app.press("text:撤销");
    await app.waitFor("id:memory-entry-mem-2");

    // Clicking fdb:// source URI navigates to workspace -> embedded PageEditorCanvas
    await app.press("id:memory-source-mem-1");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:page-editor-canvas");
  });

  test("WorkspaceView falls back to aggregated KB+Tables tree on 404, filters by kind, and embeds hideSidebar TableCanvas", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({ error: "not found" }, 404),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.kb", module_id: "kb", name: "KB", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
          ],
        }),
      },
    });
    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-tree");
    expect(app.texts()).toContain("架构设计");
    expect(app.texts()).toContain("桌面端设计");
    expect(app.texts()).toContain("任务表");

    // Clean default tree: filter pills are hidden until search is toggled open
    expect(app.accessibility("id:workspace-filter-bar")).toBeNull();
    await app.press("id:workspace-search-toggle");
    await app.waitFor("id:workspace-filter-table");
    await app.press("id:workspace-filter-table");
    await app.waitFor("id:workspace-node-tbl:tbl-1");
    await app.press("id:workspace-node-tbl:tbl-1");
    await app.waitFor("id:tables-grid-view");
    expect(app.texts()).toContain("共 2 行");
  });

  test("WorkspaceView respects disabled core.tables plugin by hiding table nodes, filter pill, and + New Table", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-1",
              space_id: "default",
              parent_id: null,
              position: 100,
              provider_plugin: "core.kb",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "桌面端设计",
              is_pinned: true,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
            {
              id: "wn-2",
              space_id: "default",
              parent_id: "wn-1",
              position: 200,
              provider_plugin: "core.tables",
              node_kind: "table",
              target_uri: "fdb://default/table/tbl-1",
              title_cache: "任务表",
              is_pinned: false,
              updated_at: "2026-04-02T09:30:00.000Z",
            },
          ],
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.kb", module_id: "kb", name: "KB", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: false },
          ],
        }),
      },
    });
    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-node-wn-1");
    expect(app.texts()).not.toContain("任务表");
    // Open search to verify filter pills omit Tables when core.tables is disabled
    await app.press("id:workspace-search-toggle");
    await app.waitFor("id:workspace-filter-all");
    await app.waitFor("id:workspace-filter-page");
    expect(app.accessibility("id:workspace-filter-table")).toBeNull();

    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-page");
    expect(app.texts()).not.toContain("新建多维表");
    expect(app.accessibility("id:workspace-create-table")).toBeNull();
  });

  test("TablesView supports direct multi-column inline editing, Saved Views, bottom aggregation bar, and Relation jump", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-grid-view");

    // 1. Bottom aggregation footer bar shows live row count + number sum/avg + boolean checked
    await app.waitFor("id:tables-aggregation-bar");
    expect(app.texts()).toContain("共 2 行");
    expect(app.texts()).toContain("工时 合计 6 · 均值 3");
    expect(app.texts()).toContain("完成 已勾选 1/2");

    // 2. Direct cell inline editing across non-primary columns (number + boolean)
    await app.press("id:tables-quick-inline-btn");
    await app.waitFor("id:tables-inline-edit-bar");
    await app.press("id:tables-inline-field-points");
    await app.waitFor("id:tables-inline-edit-input");
    await app.press("id:tables-inline-save-btn");
    await app.waitFor("text:工时 合计 12 · 均值 6");

    await app.press("id:tables-inline-field-done");
    await app.waitFor("id:tables-inline-bool-toggle");
    await app.press("id:tables-inline-bool-toggle");
    await app.waitFor("text:完成 已勾选 0/2");

    // 3. Saved Views: save current view in Kanban mode, switch back to Default, restore Saved View, then delete
    await app.press("id:tables-view-tab-kanban");
    await app.waitFor("id:tables-kanban-view");
    await app.press("id:tables-save-view-btn");
    await app.waitFor("id:tables-save-view-dialog");
    await app.type("id:tables-save-view-name-input", "进行中看板");
    await app.press("id:tables-confirm-save-view");
    await app.waitFor("text:进行中看板");

    await app.press("id:tables-saved-view-default");
    await app.waitFor("id:tables-grid-view");

    await app.press("text:进行中看板");
    await app.waitFor("id:tables-kanban-view");

    // 4. Relation chip in Row-as-Page sheet jumps directly to linked document in PageEditorCanvas
    await app.press("id:tables-kanban-card-rec-1");
    await app.waitFor("id:tables-row-sheet-body");
    await app.waitFor("id:tables-relation-chip-spec-0");
    await app.press("id:tables-relation-chip-spec-0");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:page-editor-canvas");
  });
});
