/**
 * Headless unit & UI integration tests for FDBase Knowledge & Data Workbench views.
 * Exercises real `/api/v1/*` OpenAPI endpoints via `nsh/test` `network` stubs (zero production seed data).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { en } from "../lib/i18n/locales/en";
import { zhCN } from "../lib/i18n/locales/zh-CN";
import type { KbNode, TableRecord, TableSchema } from "../lib/types";
import {
  buildKbTreeItems,
  buildRecordMarkdownProjection,
  detectCodeLanguage,
  detectFilePreviewKind,
  extractMarkdownHeadings,
  extractWikiLinks,
  findBacklinks,
  groupRecordsByCalendar,
  groupRecordsByKanban,
  sortAndFilterRecords,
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
          data: { title: "对齐 Codync 壳层", status: "进行中", due_date: "2026-04-05", points: 4 },
          body_markdown: "清理冗余文案并接入真实接口。",
          updated_at: "2026-04-02T09:00:00.000Z",
        },
        {
          id: "rec-2",
          table_id: "tbl-1",
          data: { title: "验收本地 PG17 自动启动", status: "待办", due_date: "2026-04-06", points: 2 },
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
      data: { title: "对齐 Codync 壳层", status: "已完成", due_date: "2026-04-05", points: 4 },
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
    await app.waitFor("id:pages-view");
    await app.waitFor("id:pages-rich-editor");
    expect(app.texts()).toContain("已保存");

    await app.press("id:pages-search-toggle");
    await app.waitFor("id:pages-tree-search");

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

    // Clicking fdb:// source URI navigates to pages route
    await app.press("id:memory-source-mem-1");
    await app.waitFor("id:pages-view");
  });
});
