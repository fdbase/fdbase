/**
 * Headless unit & UI integration tests for FDBase Knowledge & Data Workbench views.
 * Exercises real `/api/v1/*` OpenAPI endpoints via `nsh/test` `network` stubs (zero production seed data).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { en } from "../lib/i18n/locales/en";
import { zhCN } from "../lib/i18n/locales/zh-CN";
import type { KbNode, TableRecord, TableSchema, WorkspaceNode } from "../lib/types";
import {
  applyAdvancedTableQuery,
  buildFlatMoveDestinations,
  buildKbTreeItems,
  buildRecordMarkdownProjection,
  buildReorderItemsAfterDrop,
  buildWorkspaceBreadcrumbs,
  buildWorkspaceTreeItems,
  canDropWorkspaceNode,
  computeSiblingReorderItems,
  computeTableAggregations,
  computeTreeDropPlan,
  CREATABLE_WORKSPACE_KINDS,
  createNavHistory,
  detectCodeLanguage,
  detectFilePreviewKind,
  extractMarkdownHeadings,
  extractWikiLinks,
  filterWorkspaceNodes,
  findBacklinks,
  formatCellValue,
  formatShortDateTime,
  getCurrentNavNodeId,
  getSiblingMoveState,
  goBackNavHistory,
  goForwardNavHistory,
  groupRecordsByCalendar,
  groupRecordsByKanban,
  isDescendantOrSelf,
  parseRelationLinks,
  partitionWorkspaceTrash,
  pruneNavHistory,
  pushNavHistory,
  sortAndFilterRecords,
  synthesizeWorkspaceNodesFromFallback,
  WORKSPACE_EMPTY_CHILD_PREFIX,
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
    "GET */api/v1/spaces/default/memory/mem-1/versions*": jsonResp([
      {
        id: "ver-2",
        entry_id: "mem-1",
        version_rev: 2,
        content: "全面使用原生 NSH 桌面架构。",
        summary_line: "原生 NSH 架构",
        tier: "hot_index",
        topic_path: "decisions/desktop",
        author_kind: "user",
        actor_user_id: null,
        change_reason: "手动修订",
        created_at: "2026-04-02T09:00:00.000Z",
      },
      {
        id: "ver-1",
        entry_id: "mem-1",
        version_rev: 1,
        content: "初始桌面端架构方案。",
        summary_line: "初始方案",
        tier: "cold_note",
        topic_path: "decisions/desktop",
        author_kind: "agent_hitl",
        actor_user_id: null,
        change_reason: "初始记录",
        created_at: "2026-04-01T09:00:00.000Z",
      },
    ]),
    "POST */api/v1/spaces/default/memory/mem-1/restore": jsonResp({
      id: "mem-1",
      space_id: "default",
      kind: "decision",
      tier: "cold_note",
      topic_path: "decisions/desktop",
      version_rev: 3,
      token_estimate: 18,
      author_kind: "user",
      content: "初始桌面端架构方案。",
      source_uri: "fdb://default/kb/doc-1",
      source_label: "桌面端设计",
      tags: ["pinned"],
      updated_at: "2026-04-02T11:00:00.000Z",
    }),
    "GET */api/v1/spaces/default/memory*": jsonResp([
      {
        id: "mem-1",
        space_id: "default",
        kind: "decision",
        tier: "hot_index",
        topic_path: "decisions/desktop",
        version_rev: 2,
        token_estimate: 42,
        author_kind: "user",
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
        tier: "cold_note",
        topic_path: "reference/pg17",
        version_rev: 1,
        token_estimate: 35,
        author_kind: "agent_hitl",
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
      tier: "cold_note",
      topic_path: "reference/pg17",
      version_rev: 2,
      token_estimate: 35,
      author_kind: "user",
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
        provider_plugin: "core.workspace",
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
    expect(tree[0].expandable).toBe(true);
    expect((tree[0].children ?? []).map((c) => c.id)).toEqual(["wn-table"]);
    // Universal nesting: empty table node is also expandable with a disabled placeholder child
    const childTable = (tree[0].children ?? [])[0];
    expect(childTable.expandable).toBe(true);
    expect((childTable.children ?? []).length).toBe(1);
    expect(childTable.children?.[0].id).toBe(`${WORKSPACE_EMPTY_CHILD_PREFIX}wn-table`);
    expect(childTable.children?.[0].disabled).toBe(true);
  });

  test("computes workspace breadcrumbs, cycle-safe move targets, and sibling reorder payloads", () => {
    const nodes: WorkspaceNode[] = [
      {
        id: "n1",
        space_id: "s1",
        parent_id: null,
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://s1/page/p1",
        title_cache: "根节点",
        icon: "🚀",
        is_pinned: true,
        updated_at: "2026-04-02T10:00:00Z",
      },
      {
        id: "n2",
        space_id: "s1",
        parent_id: "n1",
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://s1/page/p2",
        title_cache: "子节点",
        is_pinned: false,
        updated_at: "2026-04-02T10:00:00Z",
      },
      {
        id: "n3",
        space_id: "s1",
        parent_id: null,
        position: 2000,
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: "fdb://s1/table/t1",
        title_cache: "数据表",
        is_pinned: false,
        updated_at: "2026-04-02T10:00:00Z",
      },
    ];

    expect(buildWorkspaceBreadcrumbs(nodes, "n2").map((b) => b.id)).toEqual(["n1", "n2"]);
    expect(isDescendantOrSelf(nodes, "n1", "n1")).toBe(true);
    expect(isDescendantOrSelf(nodes, "n2", "n1")).toBe(true);
    expect(isDescendantOrSelf(nodes, "n3", "n1")).toBe(false);
    expect(buildFlatMoveDestinations(nodes, "n1").map((d) => d.node.id)).toEqual(["n3"]);

    expect(getSiblingMoveState(nodes, "n1")).toEqual({ canMoveUp: false, canMoveDown: true });
    expect(getSiblingMoveState(nodes, "n3")).toEqual({ canMoveUp: true, canMoveDown: false });
    const reordered = computeSiblingReorderItems(nodes, "n3", "up");
    expect(reordered).toEqual([
      { id: "n3", parent_id: null, position: 1000 },
      { id: "n1", parent_id: null, position: 2000 },
    ]);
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

  test("W11/W12/W21 helpers: computeTreeDropPlan cycle safety, pruneNavHistory, and advanced table query", () => {
    const tree: WorkspaceNode[] = [
      {
        id: "n-1",
        space_id: "default",
        parent_id: null,
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/1",
        title_cache: "Root A",
        is_pinned: false,
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "n-2",
        space_id: "default",
        parent_id: null,
        position: 2000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/2",
        title_cache: "Root B",
        is_pinned: false,
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "n-1a",
        space_id: "default",
        parent_id: "n-1",
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/1a",
        title_cache: "Child A1",
        is_pinned: false,
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "n-file",
        space_id: "default",
        parent_id: null,
        position: 3000,
        provider_plugin: "core.workspace",
        node_kind: "file",
        target_uri: "fdb://default/file/f1",
        title_cache: "File",
        is_pinned: false,
        updated_at: "2027-01-01T00:00:00Z",
      },
    ];

    // Cycle & self-drop & non-nestable file drops return null
    expect(computeTreeDropPlan(tree, "n-1", "n-1", "before")).toBeNull();
    expect(computeTreeDropPlan(tree, "n-1", "n-1a", "inside")).toBeNull();
    expect(computeTreeDropPlan(tree, "n-1", "n-1a", "after")).toBeNull();
    expect(computeTreeDropPlan(tree, "n-2", "n-file", "inside")).toBeNull();

    // Valid sibling reorder before
    const beforePlan = computeTreeDropPlan(tree, "n-2", "n-1", "before");
    expect(beforePlan?.parent_id).toBeNull();
    expect(beforePlan?.orderedIds).toEqual(["n-2", "n-1", "n-file"]);
    expect(beforePlan?.items.map((i) => i.position)).toEqual([1000, 2000, 3000]);

    // Valid nesting inside another page
    const insidePlan = computeTreeDropPlan(tree, "n-2", "n-1", "inside");
    expect(insidePlan?.parent_id).toBe("n-1");
    expect(insidePlan?.orderedIds).toEqual(["n-1a", "n-2"]);

    // W11 canDropWorkspaceNode & buildReorderItemsAfterDrop cycle guard + cross-parent reorder
    expect(canDropWorkspaceNode(tree, "n-1", "n-1", "before")).toBe(false);
    expect(canDropWorkspaceNode(tree, "n-1", "n-1a", "inside")).toBe(false);
    expect(canDropWorkspaceNode(tree, "n-2", "n-1", "inside")).toBe(true);
    const dropItems = buildReorderItemsAfterDrop(tree, "n-2", "n-1", "inside");
    expect(dropItems).not.toBeNull();
    expect(dropItems?.find((i) => i.id === "n-2")).toEqual({
      id: "n-2",
      parent_id: "n-1",
      sort_order: 1,
    });
    // W4 CREATABLE_WORKSPACE_KINDS omits legacy folder
    expect(CREATABLE_WORKSPACE_KINDS.map((k) => k.kind)).toEqual(["page", "table", "file"]);
    // W12 partitionWorkspaceTrash splits active vs archived nodes
    const partitioned = partitionWorkspaceTrash([
      tree[0],
      { ...tree[1], archived_at: "2027-01-01T00:00:00Z" },
    ]);
    expect(partitioned.active.map((n) => n.id)).toEqual(["n-1"]);
    expect(partitioned.trashed.map((n) => n.id)).toEqual(["n-2"]);

    // Navigation history pruning & back/forward
    let nav = createNavHistory();
    nav = pushNavHistory(nav, "n-1");
    nav = pushNavHistory(nav, "n-2");
    nav = pushNavHistory(nav, "n-1a");
    nav = goBackNavHistory(nav);
    expect(getCurrentNavNodeId(nav)).toBe("n-2");
    nav = goForwardNavHistory(nav);
    expect(getCurrentNavNodeId(nav)).toBe("n-1a");
    const pruned = pruneNavHistory(nav, new Set(["n-1", "n-1a"]));
    expect(pruned.entries).toEqual(["n-1", "n-1a"]);
    expect(getCurrentNavNodeId(pruned)).toBe("n-1a");

    // W21 Advanced AND/OR filter groups + multi-level sort
    const fields: TableSchema["fields"] = [
      { key: "title", name: "Title", type: "text" },
      { key: "status", name: "Status", type: "select" },
      { key: "points", name: "Points", type: "number" },
    ];
    const records: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        cells: { title: "Alpha", status: "Done", points: 3 },
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "r2",
        table_id: "t1",
        cells: { title: "Beta", status: "Todo", points: 8 },
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "r3",
        table_id: "t1",
        cells: { title: "Gamma", status: "Done", points: 5 },
        updated_at: "2027-01-01T00:00:00Z",
      },
    ];
    const queried = applyAdvancedTableQuery(records, fields, {
      filterGroup: {
        op: "or",
        conditions: [
          { field: "status", op: "eq", value: "Done" },
          { field: "points", op: "gte", value: 8 },
        ],
      },
      sorts: [
        { field: "status", dir: "asc" },
        { field: "points", dir: "desc" },
      ],
    });
    expect(queried.map((r) => r.id)).toEqual(["r3", "r1", "r2"]);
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
    expect(app.texts().some((txt) => txt.startsWith("已编辑") || txt === "已保存")).toBe(true);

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

  test("MemoryView supports tier filtering, hot-layer token badge, Harness isolation notice, version history restore, and CAS 409 conflict resolution", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildTestNetwork(),
    });
    await app.press("id:harness-nav-memory");
    await app.waitFor("id:memory-view");
    await app.waitFor("id:memory-entry-mem-1");
    await app.waitFor("id:memory-hot-tokens");
    await app.waitFor("id:memory-harness-isolation-badge");
    await app.waitFor("id:memory-topic-mem-1");
    await app.waitFor("id:memory-rev-mem-1");
    expect(app.texts()).toContain("热层 42/1200 tok");
    expect(app.texts()).toContain("Harness 隔离");
    expect(app.texts()).toContain("decisions/desktop");
    expect(app.texts()).toContain("v2");

    // Tier filter switches between hot_index, cold_note, and all
    await app.press("id:memory-tier-hot_index");
    expect(app.count("id:memory-entry-mem-1")).toBe(1);
    expect(app.count("id:memory-entry-mem-2")).toBe(0);

    await app.press("id:memory-tier-cold_note");
    expect(app.count("id:memory-entry-mem-1")).toBe(0);
    expect(app.count("id:memory-entry-mem-2")).toBe(1);

    await app.press("id:memory-tier-all");
    await app.waitFor("id:memory-entry-mem-1");
    expect(app.count("id:memory-entry-mem-2")).toBe(1);

    // Version history modal lists snapshots and restores v1
    await app.press("id:memory-history-mem-1");
    await app.waitFor("id:memory-version-dialog");
    await app.waitFor("id:memory-version-item-v2");
    await app.waitFor("id:memory-version-item-v1");
    await app.press("id:memory-restore-v1");
    await app.waitFor("text:已恢复到 v1");
    await app.waitFor("text:初始桌面端架构方案。");
    expect(app.texts()).toContain("v3");

    // Optimistic CAS 409 Conflict flow
    const conflictApp = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "PATCH */api/v1/spaces/default/memory/mem-1": jsonResp(
          {
            error: "version conflict",
            expected_rev: 2,
            current_rev: 3,
            latest: {
              id: "mem-1",
              space_id: "default",
              kind: "decision",
              tier: "hot_index",
              topic_path: "decisions/desktop",
              version_rev: 3,
              token_estimate: 48,
              author_kind: "user",
              content: "服务端最新决策内容。",
              source_uri: "fdb://default/kb/doc-1",
              source_label: "桌面端设计",
              tags: ["pinned"],
              updated_at: "2026-04-02T11:30:00.000Z",
            },
          },
          409,
        ),
      },
    });
    await conflictApp.press("id:harness-nav-memory");
    await conflictApp.waitFor("id:memory-entry-mem-1");
    await conflictApp.press("id:memory-edit-mem-1");
    await conflictApp.waitFor("id:memory-editor-dialog");
    await conflictApp.press("id:memory-save-btn");
    await conflictApp.waitFor("id:memory-conflict-dialog");
    expect(conflictApp.texts()).toContain("服务端最新决策内容。");
    await conflictApp.press("id:memory-conflict-use-server");
    await conflictApp.waitFor("text:已同步服务端最新版本");
    expect(conflictApp.texts()).toContain("服务端最新决策内容。");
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
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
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
              provider_plugin: "core.workspace",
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
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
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

  test("WorkspaceView renders collapsible Favorites section, empty parent placeholder, and hover `+` subpage creation", async () => {
    const createdNodes: Record<string, unknown>[] = [];
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "桌面端设计",
              icon: "🚀",
              cover_url: "gradient:dusk",
              cover_position: 0.5,
              is_pinned: true,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
            {
              id: "wn-2",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.tables",
              node_kind: "table",
              target_uri: "fdb://default/table/tbl-1",
              title_cache: "任务表",
              icon: "table-2",
              is_pinned: false,
              updated_at: "2026-04-02T09:30:00.000Z",
            },
          ],
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
          ],
        }),
        "POST */api/v1/kb/documents": jsonResp({
          id: "doc-sub-1",
          space_id: "default",
          folder_id: null,
          title: "无标题文档",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "",
          updated_at: "2026-04-02T11:00:00.000Z",
        }),
        "GET */api/v1/kb/documents/doc-sub-1": jsonResp({
          id: "doc-sub-1",
          space_id: "default",
          folder_id: null,
          title: "无标题文档",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "",
          updated_at: "2026-04-02T11:00:00.000Z",
        }),
        "POST */api/v1/spaces/default/workspace/nodes": (req) => {
          const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          createdNodes.push(payload);
          return jsonResp({
            id: "wn-sub-1",
            space_id: "default",
            parent_id: payload.parent_id ?? null,
            position: 3000,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: payload.target_uri ?? "fdb://default/page/doc-sub-1",
            title_cache: payload.title_cache ?? "无标题文档",
            icon: null,
            is_pinned: false,
            updated_at: "2026-04-02T11:00:00.000Z",
          });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-favorites-section");
    await app.waitFor("id:workspace-favorite-wn-1");
    expect(app.texts()).toContain("收藏");
    // W2 zero-Emoji: legacy emoji icon falls back to monochrome ToneIcon
    expect(app.texts()).not.toContain("🚀");

    // Collapse and re-expand Favorites section
    await app.press("id:workspace-favorites-toggle");
    expect(app.accessibility("id:workspace-favorite-wn-1")).toBeNull();
    await app.press("id:workspace-favorites-toggle");
    await app.waitFor("id:workspace-favorite-wn-1");

    // Expand empty page node -> shows faint disabled "内无子页面" placeholder
    await app.press("id:workspace-expand-wn-1");
    await app.waitFor("id:workspace-empty-child-wn-1");
    expect(app.texts()).toContain("内无子页面");

    // Hover wn-1 and click `+` micro-button -> opens W4 CreateNodeMenu (no Folder) -> creates subpage with parent_id = "wn-1"
    await app.hover("id:workspace-node-row-wn-1");
    await app.press("id:workspace-node-add-wn-1");
    await app.waitFor("id:workspace-create-node-menu");
    await app.waitFor("id:workspace-create-page");
    await app.waitFor("id:workspace-create-table");
    await app.waitFor("id:workspace-create-file");
    expect(app.accessibility("id:workspace-create-folder")).toBeNull();
    await app.press("id:workspace-create-page");
    await app.waitFor("id:workspace-node-wn-sub-1");
    expect(createdNodes.length).toBe(1);
    expect(createdNodes[0].parent_id).toBe("wn-1");
    expect(app.accessibility("id:workspace-empty-child-wn-1")).toBeNull();
  });

  test("WorkspaceView ContextMenu & `...` menu support pin, copy link, duplicate (200 & 404 fallback), rename, move, reorder, and delete+Undo", async () => {
    const patchCalls: { url: string; body: Record<string, unknown> }[] = [];
    const reorderCalls: Record<string, unknown>[] = [];
    let duplicateReturn404 = false;

    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "桌面端设计",
              icon: null,
              is_pinned: false,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
            {
              id: "wn-2",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-2",
              title_cache: "视觉规范",
              icon: null,
              is_pinned: false,
              updated_at: "2026-04-02T08:00:00.000Z",
            },
          ],
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
          ],
        }),
        "GET */api/v1/kb/documents/doc-2": jsonResp({
          id: "doc-2",
          space_id: "default",
          folder_id: null,
          title: "视觉规范",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "# 视觉规范",
          updated_at: "2026-04-02T08:00:00.000Z",
        }),
        "PATCH */api/v1/workspace/nodes/*": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          patchCalls.push({ url: req.url, body });
          const id = req.url.split("/").pop() ?? "wn-1";
          return jsonResp({
            id,
            space_id: "default",
            parent_id: body.parent_id !== undefined ? body.parent_id : null,
            position: typeof body.position === "number" ? body.position : 1000,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: `fdb://default/page/${id === "wn-2" ? "doc-2" : "doc-1"}`,
            title_cache:
              typeof body.title_cache === "string"
                ? body.title_cache
                : id === "wn-2"
                  ? "视觉规范"
                  : "桌面端设计",
            is_pinned: typeof body.is_pinned === "boolean" ? body.is_pinned : false,
            updated_at: "2026-04-02T12:00:00.000Z",
          });
        },
        "PATCH */api/v1/kb/documents/*": jsonResp({
          id: "doc-1",
          space_id: "default",
          title: "新架构总览",
          kind: "markdown",
          updated_at: "2026-04-02T12:00:00.000Z",
        }),
        "POST */api/v1/workspace/nodes/*/duplicate": () => {
          if (duplicateReturn404) {
            return jsonResp({ error: "not found" }, 404);
          }
          return jsonResp({
            id: "wn-dup-1",
            space_id: "default",
            parent_id: null,
            position: 1500,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: "fdb://default/page/doc-1",
            title_cache: "桌面端设计 (副本)",
            is_pinned: false,
            updated_at: "2026-04-02T12:10:00.000Z",
          });
        },
        "POST */api/v1/kb/documents": jsonResp({
          id: "doc-fallback-dup",
          space_id: "default",
          folder_id: null,
          title: "视觉规范 (副本)",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "# 视觉规范",
          updated_at: "2026-04-02T12:15:00.000Z",
        }),
        "GET */api/v1/kb/documents/doc-fallback-dup": jsonResp({
          id: "doc-fallback-dup",
          space_id: "default",
          folder_id: null,
          title: "视觉规范 (副本)",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "# 视觉规范",
          updated_at: "2026-04-02T12:15:00.000Z",
        }),
        "POST */api/v1/spaces/default/workspace/nodes": (req) => {
          const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp({
            id: "wn-fallback-dup",
            space_id: "default",
            parent_id: payload.parent_id ?? null,
            position: 2100,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: payload.target_uri ?? "fdb://default/page/doc-fallback-dup",
            title_cache: payload.title_cache ?? "视觉规范 (副本)",
            is_pinned: false,
            updated_at: "2026-04-02T12:15:00.000Z",
          });
        },
        "POST */api/v1/spaces/default/workspace/nodes/reorder": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          reorderCalls.push(body);
          return jsonResp({ nodes: [] });
        },
        "DELETE */api/v1/workspace/nodes/*": jsonResp({ deleted: true }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-1");
    await app.waitFor("id:workspace-node-wn-2");

    // 1. Right-click wn-1 -> verify footer meta & Add to Favorites
    await app.rightClick("id:workspace-node-wn-1");
    await app.waitFor("id:ctx-toggle-pin-wn-1");
    await app.waitFor("id:ctx-meta-wn-1");
    expect(app.texts()).toContain(`上次编辑 ${formatShortDateTime("2026-04-02T10:00:00.000Z")}`);
    await app.press("id:ctx-toggle-pin-wn-1");
    await app.waitFor("id:workspace-favorite-wn-1");
    expect(patchCalls.some((c) => c.url.endsWith("/wn-1") && c.body.is_pinned === true)).toBe(true);

    // 2. Open menu via `...` hover button -> Copy link
    await app.hover("id:workspace-node-row-wn-1");
    await app.press("id:workspace-node-more-wn-1");
    await app.waitFor("id:ctx-copy-link-wn-1");
    await app.press("id:ctx-copy-link-wn-1");
    await app.waitFor("text:已拷贝链接");

    // 3. Duplicate via backend POST /duplicate
    await app.rightClick("id:workspace-node-wn-1");
    await app.waitFor("id:ctx-duplicate-wn-1");
    await app.press("id:ctx-duplicate-wn-1");
    await app.waitFor("id:workspace-node-wn-dup-1");

    // 4. Duplicate with 404 fallback on older server
    duplicateReturn404 = true;
    await app.rightClick("id:workspace-node-wn-2");
    await app.waitFor("id:ctx-duplicate-wn-2");
    await app.press("id:ctx-duplicate-wn-2");
    await app.waitFor("id:workspace-node-wn-fallback-dup");

    // 5. Rename wn-1
    await app.rightClick("id:workspace-node-wn-1");
    await app.waitFor("id:ctx-rename-wn-1");
    await app.press("id:ctx-rename-wn-1");
    await app.waitFor("id:workspace-rename-dialog");
    await app.clear("id:workspace-rename-input");
    await app.type("id:workspace-rename-input", "新架构总览");
    await app.press("id:workspace-confirm-rename");
    await app.waitFor("text:已重命名为「新架构总览」");
    expect(app.texts()).toContain("新架构总览");

    // 6. Move wn-2 under wn-1 via MoveNodeDialog (verify self is excluded)
    await app.rightClick("id:workspace-node-wn-2");
    await app.waitFor("id:ctx-move-wn-2");
    await app.press("id:ctx-move-wn-2");
    await app.waitFor("id:workspace-move-dialog");
    expect(app.accessibility("id:move-target-wn-2")).toBeNull();
    await app.press("id:move-target-wn-1");
    await app.press("id:workspace-confirm-move");
    await app.waitFor("text:已移动「视觉规范」");
    expect(patchCalls.some((c) => c.url.endsWith("/wn-2") && c.body.parent_id === "wn-1")).toBe(true);

    // 7. Sibling reorder (move wn-1 down)
    await app.rightClick("id:workspace-node-wn-1");
    await app.waitFor("id:ctx-move-down-wn-1");
    await app.press("id:ctx-move-down-wn-1");
    expect(reorderCalls.length).toBe(1);

    // 8. Move to Trash + Undo restores node immediately
    await app.rightClick("id:workspace-node-wn-2");
    await app.waitFor("id:ctx-delete-wn-2");
    await app.press("id:ctx-delete-wn-2");
    await app.waitFor("text:撤销");
    expect(app.accessibility("id:workspace-node-wn-2")).toBeNull();
    await app.press("text:撤销");
    await app.waitFor("id:workspace-node-wn-2");
  });

  test("WorkspaceView renders localized English Favorites & empty placeholder under en-US", async () => {
    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "en-US",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-en-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "Product Spec",
              icon: "📘",
              is_pinned: true,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
          ],
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [{ id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true }],
        }),
      },
    });
    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-favorites-section");
    expect(app.texts()).toContain("Favorites");
    await app.press("id:workspace-expand-wn-en-1");
    await app.waitFor("id:workspace-empty-child-wn-en-1");
    expect(app.texts()).toContain("No pages inside");
  });

  test("TablesView 5th view 仪表盘 isolates table_view canvas, persists widget edits, and syncs live record updates", async () => {
    const queriedCanvasUrls: string[] = [];
    const savedCanvasPayloads: Record<string, unknown>[] = [];
    let tableCanvasState = {
      id: "cv-table-1",
      space_id: "default",
      scope_type: "table_view",
      table_id: "tbl-1",
      title: "任务表 仪表盘",
      revision: 1,
      is_default: true,
      updated_at: "2026-04-02T10:00:00.000Z",
      layout: {
        version: 1,
        columns: 4,
        widgets: [
          {
            id: "td-stat-tbl-1",
            source_id: "table.tbl-1.summary",
            title: "任务表 · 概览",
            icon: "table-2",
            size: "2x1",
            supported_sizes: ["1x1", "2x1", "4x1"],
            x: 0,
            y: 0,
            config: { table_id: "tbl-1", mode: "summary" },
          },
          {
            id: "td-chart-tbl-1",
            source_id: "table.tbl-1",
            title: "按状态分布",
            icon: "blocks",
            size: "2x1",
            supported_sizes: ["1x1", "2x1", "2x2"],
            x: 2,
            y: 0,
            config: {
              table_id: "tbl-1",
              chart_type: "bar",
              agg_op: "sum",
              metric_field: "points",
              group_by: "status",
            },
          },
        ],
      },
    };

    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/canvases*": (req) => {
          queriedCanvasUrls.push(req.url);
          if (req.url.includes("scope_type=table_view") && req.url.includes("table_id=tbl-1")) {
            return jsonResp({ canvases: [tableCanvasState] });
          }
          return jsonResp({ canvases: [] });
        },
        "POST */api/v1/canvases/cv-table-1/resolve": jsonResp({ error: "fallback local" }, 404),
        "PUT */api/v1/canvases/cv-table-1": (req) => {
          const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          savedCanvasPayloads.push(payload);
          tableCanvasState = {
            ...tableCanvasState,
            layout: (payload.layout as typeof tableCanvasState.layout) ?? tableCanvasState.layout,
            revision: tableCanvasState.revision + 1,
          };
          return jsonResp(tableCanvasState);
        },
      },
    });

    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-grid-view");

    // Switch to 5th view "仪表盘"
    await app.press("id:tables-view-tab-dashboard");
    await app.waitFor("id:table-dashboard-view");
    await app.waitFor("id:bento-grid");
    await app.waitFor("id:widget-card-td-stat-tbl-1");
    await app.waitFor("id:widget-card-td-chart-tbl-1");

    // Verify strict table_view + table_id isolation on backend query
    expect(
      queriedCanvasUrls.some(
        (u) => u.includes("scope_type=table_view") && u.includes("table_id=tbl-1"),
      ),
    ).toBe(true);
    const initialDashTexts = app.texts().join(" | ");
    expect(initialDashTexts).toContain("任务表 · 专属仪表盘（2 条记录）");
    expect(initialDashTexts).toContain("工时合计");
    expect(initialDashTexts).toContain("6");

    // Add a widget via reused WidgetGallerySheet and verify PUT persistence to table_view canvas
    await app.press("id:table-dashboard-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("id:gallery-add-builtin.countdown");
    await app.waitFor("text:已添加「版本里程碑」");
    expect(savedCanvasPayloads.length).toBeGreaterThanOrEqual(1);

    // Mutate a record via Kanban status move (returns points=10 -> total sum=12) and verify live dashboard sync
    await app.press("id:tables-view-tab-kanban");
    await app.waitFor("id:tables-kanban-view");
    await app.press("id:tables-kanban-move-rec-1-已完成");

    await app.press("id:tables-view-tab-dashboard");
    await app.waitFor("id:table-dashboard-view");
    await app.waitFor("text:12");
  });

  test("WorkspaceView W1/W4/W12/W28: topbar `+` Popover toggles cleanly (no Folder), `...` Popover dispatches AI pipeline, and Trash Drawer restores & permanently deletes", async () => {
    const restoreCalls: string[] = [];
    const permanentDeleteCalls: string[] = [];

    let archivedNodes = [
      {
        id: "wn-trash-1",
        space_id: "default",
        parent_id: null,
        position: 5000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/doc-2",
        title_cache: "已归档会议纪要",
        icon: null,
        is_pinned: false,
        archived_at: "2026-04-03T09:15:00.000Z",
        updated_at: "2026-04-03T09:15:00.000Z",
      },
      {
        id: "wn-trash-2",
        space_id: "default",
        parent_id: null,
        position: 6000,
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: "fdb://default/table/tbl-1",
        title_cache: "废弃冲刺表",
        icon: null,
        is_pinned: false,
        archived_at: "2026-04-03T08:00:00.000Z",
        updated_at: "2026-04-03T08:00:00.000Z",
      },
    ];

    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes/trash": () =>
          jsonResp({ nodes: archivedNodes }),
        "POST */api/v1/spaces/default/workspace/nodes/*/restore": (req) => {
          const parts = req.url.split("/");
          const nodeId = parts[parts.length - 2] ?? "wn-trash-1";
          restoreCalls.push(nodeId);
          const found = archivedNodes.find((n) => n.id === nodeId);
          archivedNodes = archivedNodes.filter((n) => n.id !== nodeId);
          return jsonResp({
            ...(found ?? archivedNodes[0]),
            id: nodeId,
            archived_at: null,
          });
        },
        "DELETE */api/v1/spaces/default/workspace/nodes/*/permanent": (req) => {
          const parts = req.url.split("/");
          const nodeId = parts[parts.length - 2] ?? "wn-trash-2";
          permanentDeleteCalls.push(nodeId);
          archivedNodes = archivedNodes.filter((n) => n.id !== nodeId);
          return jsonResp({ deleted: true, id: nodeId });
        },
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "桌面端设计",
              icon: null,
              is_pinned: false,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
          ],
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
          ],
        }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-1");
    await app.waitFor("id:workspace-sidebar-topbar");

    // 1. W1 & W4: Topbar `+` Popover opens cleanly on single press (no double-toggle) and omits Folder
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-node-menu");
    await app.waitFor("id:workspace-create-page");
    await app.waitFor("id:workspace-create-table");
    await app.waitFor("id:workspace-create-file");
    expect(app.accessibility("id:workspace-create-folder")).toBeNull();
    // Second press closes cleanly (wait for Popover exit transition to finish)
    await app.press("id:workspace-create-menu-btn");
    await app.waitUntil(() => app.accessibility("id:workspace-create-node-menu") === null);

    // 2. W12: Trash Drawer opens, lists archived nodes, restores one, and inline-confirms permanent delete
    await app.press("id:workspace-trash-btn");
    await app.waitFor("id:workspace-trash-drawer");
    await app.waitFor("id:workspace-trash-item-wn-trash-1");
    await app.waitFor("id:workspace-trash-item-wn-trash-2");

    // Restore wn-trash-1 -> appears in active tree
    await app.press("id:workspace-trash-restore-wn-trash-1");
    await app.waitFor("text:已还原「已归档会议纪要」");
    expect(restoreCalls).toEqual(["wn-trash-1"]);
    expect(app.accessibility("id:workspace-trash-item-wn-trash-1")).toBeNull();

    // Inline confirmation for permanent delete on wn-trash-2 (no native confirm)
    await app.press("id:workspace-trash-delete-wn-trash-2");
    await app.waitFor("id:workspace-trash-confirm-bar-wn-trash-2");
    await app.press("id:workspace-trash-confirm-delete-wn-trash-2");
    await app.waitFor("text:已永久删除「废弃冲刺表」");
    expect(permanentDeleteCalls).toEqual(["wn-trash-2"]);
    expect(app.accessibility("id:workspace-trash-item-wn-trash-2")).toBeNull();

    // Close Trash drawer & verify restored node is visible in active tree
    await app.press("id:workspace-trash-close");
    await app.waitFor("id:workspace-node-wn-trash-1");

    // 3. W1 & W28: Row `...` Popover opens independently & dispatches AI knowledge pipeline
    await app.hover("id:workspace-node-row-wn-1");
    await app.press("id:workspace-node-more-wn-1");
    await app.waitFor("id:ctx-ai-pipeline-wn-1");
    await app.press("id:ctx-ai-pipeline-wn-1");
    await app.waitFor("text:已派发「桌面端设计」AI 知识流管道");
    expect(app.texts()).toContain("active:agent");
  });

  test("WorkspaceView W3/W4/W5/W10/W12: safe `•••` delete (no top-bar ×), live title sync to tree/breadcrumbs/favorites, resource plugin menu, and `<` `>` nav history", async () => {
    const patchCalls: { url: string; body: Record<string, unknown> }[] = [];

    const app = await open("./workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...buildTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "桌面端设计",
              icon: "file-text",
              is_pinned: true,
              updated_at: "2026-04-02T10:00:00.000Z",
            },
            {
              id: "wn-2",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-2",
              title_cache: "视觉规范",
              icon: "sparkles",
              is_pinned: false,
              updated_at: "2026-04-02T09:00:00.000Z",
            },
          ],
        }),
        "GET */api/v1/kb/documents/doc-2": jsonResp({
          id: "doc-2",
          space_id: "default",
          folder_id: null,
          title: "视觉规范",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "# 视觉规范\n\n细节说明。",
          updated_at: "2026-04-02T09:00:00.000Z",
        }),
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
            { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
            {
              id: "ext.whiteboard",
              module_id: "whiteboard",
              name: "白板画布",
              description: "自由构图与流程图协作",
              category: "knowledge",
              enabled: true,
            },
          ],
        }),
        "PATCH */api/v1/workspace/nodes/*": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          patchCalls.push({ url: req.url, body });
          const id = req.url.split("/").pop() ?? "wn-1";
          return jsonResp({
            id,
            space_id: "default",
            parent_id: null,
            position: id === "wn-2" ? 2000 : 1000,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: `fdb://default/page/${id === "wn-2" ? "doc-2" : "doc-1"}`,
            title_cache: typeof body.title_cache === "string" ? body.title_cache : "桌面端设计",
            icon: "file-text",
            is_pinned: id === "wn-1",
            updated_at: "2026-04-02T12:00:00.000Z",
          });
        },
        "PATCH */api/v1/kb/documents/*": jsonResp({
          id: "doc-1",
          space_id: "default",
          title: "实时标题同步",
          kind: "markdown",
          updated_at: "2026-04-02T12:00:00.000Z",
        }),
        "DELETE */api/v1/workspace/nodes/*": jsonResp({ deleted: true }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-1");
    await app.waitFor("id:workspace-node-wn-2");
    await app.waitFor("id:pages-title-input");

    // 1. W4: Top-bar `+` menu lists enabled space resource plugin (`ext.whiteboard`) alongside Page/Table/File, no Folder
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-node-menu");
    await app.waitFor("id:workspace-create-plugin-ext.whiteboard");
    expect(app.accessibility("id:workspace-create-folder")).toBeNull();
    await app.press("id:workspace-create-menu-btn");
    await app.waitUntil(() => app.accessibility("id:workspace-create-node-menu") === null);

    // 2. W5: Editing document title in PageEditorCanvas syncs live to left tree, breadcrumbs, and Favorites
    await app.clear("id:pages-title-input");
    await app.type("id:pages-title-input", "实时标题同步");
    await app.waitFor("text:实时标题同步");
    expect(app.texts()).toContain("实时标题同步");
    // Wait for debounced PATCH title_cache sync
    await app.waitFor("id:pages-breadcrumb-current");
    expect(
      patchCalls.some((c) => c.url.endsWith("/wn-1") && c.body.title_cache === "实时标题同步"),
    ).toBe(true);

    // 3. W12: `<` `>` nav history buttons navigate back & forward between selected nodes
    await app.press("id:workspace-node-wn-2");
    await app.waitFor("id:workspace-page-canvas-doc-2");
    await app.press("id:workspace-nav-back");
    await app.waitFor("id:workspace-page-canvas-doc-1");
    await app.press("id:workspace-nav-forward");
    await app.waitFor("id:workspace-page-canvas-doc-2");

    // 4. W3: No dangerous top-bar `×` delete button; delete lives safely inside `•••` More menu with Undo
    expect(app.accessibility("id:pages-delete-btn")).toBeNull();
    await app.press("id:chrome-more-btn");
    await app.waitFor("id:chrome-more-menu");
    await app.waitFor("id:pages-delete-btn");
    await app.press("id:pages-delete-btn");
    await app.waitFor("text:撤销");
    expect(app.accessibility("id:workspace-node-wn-2")).toBeNull();
    await app.press("text:撤销");
    await app.waitFor("id:workspace-node-wn-2");
  });
});
