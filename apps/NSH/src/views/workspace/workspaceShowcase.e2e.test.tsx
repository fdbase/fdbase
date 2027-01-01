/**
 * Real macOS AppKit E2E Showcase & Visual Verification Suite (`nsh/test`).
 *
 * Drives the REAL `WorkspaceView`, `PagesView`, `TablesView`, `FilesView`, and
 * `MediaSubPluginHost` via `WorkspaceShowcaseHarness.tsx` at 1280x840.
 *
 * - When `SHOWCASE_SHOT_DIR` is unset (default headless `make -C apps/NSH test-nsh`),
 *   skips `app.screenshot` so CI / local headless runs stay 100% green without writing files.
 * - When `SHOWCASE_SHOT_DIR` is set (e.g. `nsh test --target macos --headless`),
 *   captures 12 real 1280x840 PNGs and asserts every PNG is non-empty.
 */
import { type App, describe, expect, open, type StubRequest, type StubResponse, test } from "nsh/test";

const ENV_SHOT_DIR = (process.env.SHOWCASE_SHOT_DIR ?? "").trim().replace(/\/+$/, "");
const FALLBACK_SHOT_DIR = "build/showcase-screenshots";
let screenshotSupported: boolean | null = null;

async function captureShot(app: App, filename: string): Promise<void> {
  if (screenshotSupported === false) return;
  const dir = ENV_SHOT_DIR || FALLBACK_SHOT_DIR;
  await app.wait(150);
  try {
    const bytes = await app.screenshot(`${dir}/${filename}`);
    screenshotSupported = true;
    expect(bytes.length).toBeGreaterThan(0);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !ENV_SHOT_DIR &&
      (code === "ERR_NSH_TEST_UNSUPPORTED" ||
        msg.includes("UNSUPPORTED") ||
        msg.includes("needs a real platform") ||
        msg.includes("--target"))
    ) {
      screenshotSupported = false;
      return;
    }
    throw err;
  }
}

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const FLAGSHIP_PAGE_MD = [
  "## 一、核心目标与季度北极星",
  "",
  "FDBase Q1 聚焦 **PG17 单真源知识中枢** 与 **NSH 原生桌面工作台**，统一文档、多维表、原件文件与全媒体扩展。",
  "",
  "> [!IMPORTANT]",
  "> 所有知识节点共享统一的 `workspace_nodes` 混合树，支持零目录冗余的任意层级嵌套与毫秒级增量同步。",
  "",
  "<details>",
  "<summary>展开查看 Q1 架构评审核心里程碑</summary>",
  "",
  "- [x] 完成 46px 顶栏对齐与单色线性图标库迁移",
  "- [x] 落地多维表强类型字段（多选色板、日期范围、成员、关联、汇总、公式）",
  "- [x] 接入 Refinery 合同摘要双面文件卡与原生 DiffView 版本回溯",
  "</details>",
  "",
  "## 二、系统吞吐与同步模型",
  "",
  "$$\\text{Throughput}_{Q1} = \\frac{N_{\\text{nodes}} \\cdot \\eta_{\\text{cache}}}{T_{\\text{p95}} + \\delta_{\\text{wal}}}$$",
  "",
  "```mermaid",
  "flowchart LR",
  "  Tree[统一知识树] --> Page[块级文档]",
  "  Tree --> Table[多维数据表]",
  "  Table --> Bento[仪表盘聚合]",
  "  Page --> Refinery[Refinery摘要]",
  "```",
  "",
  "![FDBase Q1 架构评审空间视图|width=75%|align=center](asset:/assets/covers/cover-arch.jpg)",
  "",
  "## 三、实时嵌入中枢",
  "",
  "```fdb-embed",
  '{"kind":"table","id":"tbl-roadmap","view":"view-all","title":"Q1 核心交付路线图"}',
  "```",
  "",
  "```fdb-embed",
  '{"kind":"file","id":"file-contract-pdf","title":"Refinery 合同摘要.pdf"}',
  "```",
  "",
  "```fdb-embed",
  '{"kind":"meeting","id":"mtg-q1-review","title":"Q1 架构评审例会"}',
  "```",
].join("\n");

const VERSION_V3_MD = FLAGSHIP_PAGE_MD;

const VERSION_V2_MD = [
  "## 一、核心目标与季度北极星",
  "",
  "FDBase Q1 聚焦 PG17 单真源知识中枢与 NSH 桌面端体验打磨，统一文档与多维表入口。",
  "",
  "> [!NOTE]",
  "> 正在推进统一知识树混合嵌套与多维表强类型字段改造。",
  "",
  "## 二、系统吞吐与同步模型",
  "",
  "- P95 本地写入延迟目标：<= 12ms",
  "- 版本历史采用增量快照并支持一键回滚",
  "",
  "## 三、实时嵌入中枢",
  "",
  "- 待接入 Q1 核心交付路线图实时表格嵌入",
  "- 待接入 Refinery 合同摘要双面文件卡",
].join("\n");

const VERSION_V1_MD = [
  "## 一、核心目标与季度北极星",
  "",
  "FDBase Q1 知识中枢立项初稿：梳理文档、多维表与文件原件的统一存储方案。",
  "",
  "## 二、初版待办",
  "",
  "- [ ] 确定 PG17 节点树表结构",
  "- [ ] 梳理客户原声需求池优先级",
].join("\n");

interface ShowcaseWorkspaceNode {
  id: string;
  org_id: string;
  space_id: string;
  parent_id: string | null;
  position: number;
  provider_plugin: string;
  node_kind: string;
  target_uri: string;
  title_cache: string;
  icon: string | null;
  cover_url: string | null;
  cover_position: number;
  is_pinned: boolean;
  archived_at: string | null;
  updated_at: string;
}

interface ShowcaseDoc {
  id: string;
  space_id: string;
  folder_id: string | null;
  title: string;
  kind: string;
  mime_type: string;
  content_md: string;
  size_bytes: number;
  version: number;
  updated_at: string;
}

function buildShowcaseNetwork(opts?: {
  flagshipCover?: string;
}): Record<string, StubResponse | ((req: StubRequest) => StubResponse)> {
  const flagshipCover = opts?.flagshipCover ?? "preset:arch";

  const activeNodes: ShowcaseWorkspaceNode[] = [
    {
      id: "wn-flagship",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 1000,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-flagship",
      title_cache: "FDBase Q1 产品路线与知识中枢",
      icon: "tone:compass",
      cover_url: flagshipCover,
      cover_position: 0.45,
      is_pinned: true,
      archived_at: null,
      updated_at: "2026-03-20T10:30:00.000Z",
    },
    {
      id: "wn-arch",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: "wn-flagship",
      position: 1100,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-arch",
      title_cache: "架构评审 · PG17 单真源",
      icon: "tone:cpu",
      cover_url: "preset:mist",
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-19T16:10:00.000Z",
    },
    {
      id: "wn-voice",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: "wn-flagship",
      position: 1200,
      provider_plugin: "core.tables",
      node_kind: "table",
      target_uri: "fdb://default/table/tbl-customers",
      title_cache: "客户原声需求池",
      icon: "tone:users",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-19T11:40:00.000Z",
    },
    {
      id: "wn-contract",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: "wn-flagship",
      position: 1300,
      provider_plugin: "core.kb",
      node_kind: "file",
      target_uri: "fdb://default/file/file-contract-pdf",
      title_cache: "Refinery 合同摘要.pdf",
      icon: "tone:paperclip",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-18T14:20:00.000Z",
    },
    {
      id: "wn-table-roadmap",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 2000,
      provider_plugin: "core.tables",
      node_kind: "table",
      target_uri: "fdb://default/table/tbl-roadmap",
      title_cache: "Q1 核心交付路线图",
      icon: "tone:table-2",
      cover_url: "preset:sage",
      cover_position: 0.5,
      is_pinned: true,
      archived_at: null,
      updated_at: "2026-03-20T09:45:00.000Z",
    },
    {
      id: "wn-weekly",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: "wn-table-roadmap",
      position: 2100,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-weekly",
      title_cache: "研发周会与里程碑复盘",
      icon: "tone:calendar",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-18T09:00:00.000Z",
    },
    {
      id: "wn-draft",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 3000,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-draft",
      title_cache: "新想法草稿",
      icon: null,
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-20T11:05:00.000Z",
    },
    {
      id: "wn-visual-qa",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 4000,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-qa",
      title_cache: "桌面端视觉走查清单",
      icon: "tone:sparkles",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: null,
      updated_at: "2026-03-17T18:00:00.000Z",
    },
  ];

  const trashNodes: ShowcaseWorkspaceNode[] = [
    {
      id: "wn-trash-1",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 9000,
      provider_plugin: "core.kb",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-old-q4",
      title_cache: "2025 Q4 旧版架构草案",
      icon: "tone:file-text",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: "2026-03-14T16:20:00.000Z",
      updated_at: "2026-03-14T16:20:00.000Z",
    },
    {
      id: "wn-trash-2",
      org_id: "org-fdbase",
      space_id: "default",
      parent_id: null,
      position: 9100,
      provider_plugin: "core.tables",
      node_kind: "table",
      target_uri: "fdb://default/table/tbl-legacy",
      title_cache: "历史迁移核对表",
      icon: "tone:table-2",
      cover_url: null,
      cover_position: 0.5,
      is_pinned: false,
      archived_at: "2026-03-16T09:45:00.000Z",
      updated_at: "2026-03-16T09:45:00.000Z",
    },
  ];

  const documents: ShowcaseDoc[] = [
    {
      id: "doc-flagship",
      space_id: "default",
      folder_id: null,
      title: "FDBase Q1 产品路线与知识中枢",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: FLAGSHIP_PAGE_MD,
      size_bytes: FLAGSHIP_PAGE_MD.length,
      version: 3,
      updated_at: "2026-03-20T10:30:00.000Z",
    },
    {
      id: "doc-arch",
      space_id: "default",
      folder_id: null,
      title: "架构评审 · PG17 单真源",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 架构评审\n\n采用 PG17 作为唯一真源，零 SQLite 双库漂移，所有视图与多维表聚合直连内核索引。",
      size_bytes: 120,
      version: 2,
      updated_at: "2026-03-19T16:10:00.000Z",
    },
    {
      id: "doc-weekly",
      space_id: "default",
      folder_id: null,
      title: "研发周会与里程碑复盘",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "## 本周完成\n\n- 完成知识树拖拽排序与回收站抽屉\n- 完成多维表 5 视图仪表盘与行转文档 3 模式",
      size_bytes: 96,
      version: 1,
      updated_at: "2026-03-18T09:00:00.000Z",
    },
    {
      id: "doc-draft",
      space_id: "default",
      folder_id: null,
      title: "新想法草稿",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "",
      size_bytes: 0,
      version: 1,
      updated_at: "2026-03-20T11:05:00.000Z",
    },
    {
      id: "doc-qa",
      space_id: "default",
      folder_id: null,
      title: "桌面端视觉走查清单",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "## 走查重点\n\n1. 明暗主题 WCAG AA 对比度\n2. 46px 顶栏对齐与 48px 正文缩进一致",
      size_bytes: 84,
      version: 1,
      updated_at: "2026-03-17T18:00:00.000Z",
    },
    {
      id: "file-contract-pdf",
      space_id: "default",
      folder_id: null,
      title: "Refinery 合同摘要.pdf",
      kind: "file",
      mime_type: "application/pdf",
      content_md:
        "核心摘要：年度企业授权协议（2026.04 - 2027.03），包含本地部署 PG17 集群 SLA 99.95% 与 30 天提前续约通知条款。",
      size_bytes: 184320,
      version: 1,
      updated_at: "2026-03-18T14:20:00.000Z",
    },
  ];

  const versionSummaries = [
    {
      id: "ver-3",
      version_num: 3,
      title: "FDBase Q1 产品路线与知识中枢",
      char_count: VERSION_V3_MD.length,
      created_at: "2026-03-20T10:30:00.000Z",
      created_by: "林然",
    },
    {
      id: "ver-2",
      version_num: 2,
      title: "FDBase Q1 路线图（评审修订版）",
      char_count: VERSION_V2_MD.length,
      created_at: "2026-03-18T15:10:00.000Z",
      created_by: "陈晨",
    },
    {
      id: "ver-1",
      version_num: 1,
      title: "FDBase Q1 立项初稿",
      char_count: VERSION_V1_MD.length,
      created_at: "2026-03-10T09:20:00.000Z",
      created_by: "周明远",
    },
  ];

  const versionDetails: Record<string, (typeof versionSummaries)[number] & { content_md: string }> = {
    "ver-3": { ...versionSummaries[0], content_md: VERSION_V3_MD },
    "ver-2": { ...versionSummaries[1], content_md: VERSION_V2_MD },
    "ver-1": { ...versionSummaries[2], content_md: VERSION_V1_MD },
  };

  const roadmapTableSummary = {
    id: "tbl-roadmap",
    space_id: "default",
    slug: "q1-roadmap",
    name: "Q1 核心交付路线图",
    description: "统筹 FDBase Q1 知识中枢、多维表与 Refinery 交付节奏",
    record_count: 8,
    field_count: 10,
    updated_at: "2026-03-20T09:45:00.000Z",
    views: [
      {
        id: "view-all",
        name: "全部交付",
        viewMode: "grid",
        filterField: "__all__",
        filterValue: "",
        searchQuery: "",
      },
      {
        id: "view-in-progress",
        name: "进行中",
        viewMode: "grid",
        filterField: "status",
        filterValue: "进行中",
        searchQuery: "",
      },
    ],
  };

  const roadmapFields = [
    { id: "f-title", key: "title", name: "交付项", field_type: "text", width_px: 220 },
    {
      id: "f-status",
      key: "status",
      name: "状态",
      field_type: "select",
      width_px: 108,
      options_json: {
        options: ["待排期", "进行中", "评审中", "已上线"],
        option_colors: {
          待排期: "neutral",
          进行中: "cobalt",
          评审中: "warning",
          已上线: "added",
        },
      },
    },
    {
      id: "f-tags",
      key: "tags",
      name: "模块标签",
      field_type: "multi_select",
      width_px: 168,
      options_json: {
        options: ["知识库", "多维表", "Refinery", "NSH桌面", "PG17"],
        option_colors: {
          知识库: "cobalt",
          多维表: "added",
          Refinery: "warning",
          NSH桌面: "subtle",
          PG17: "destructive",
        },
      },
    },
    {
      id: "f-schedule",
      key: "schedule",
      name: "排期窗口",
      field_type: "text",
      width_px: 176,
      options_json: {
        semantic_type: "date_range",
        reminder_enabled: true,
      },
    },
    {
      id: "f-owner",
      key: "owner",
      name: "负责人",
      field_type: "text",
      width_px: 112,
      options_json: {
        semantic_type: "member",
        allow_multiple_members: false,
      },
    },
    {
      id: "f-rel",
      key: "customer_req",
      name: "关联原声",
      field_type: "text",
      width_px: 160,
      options_json: {
        semantic_type: "relation",
        relation_target: "tbl-customers",
      },
    },
    {
      id: "f-rollup",
      key: "req_votes",
      name: "原声票数",
      field_type: "number",
      width_px: 96,
      options_json: {
        semantic_type: "rollup",
        relation_field: "customer_req",
        target_field: "votes",
        agg: "sum",
      },
    },
    {
      id: "f-points",
      key: "story_points",
      name: "点数",
      field_type: "number",
      width_px: 80,
    },
    {
      id: "f-formula",
      key: "score_weight",
      name: "权重分",
      field_type: "text",
      width_px: 92,
      options_json: {
        semantic_type: "formula",
        expression: "{story_points} * 10",
      },
    },
    {
      id: "f-done",
      key: "done",
      name: "验收",
      field_type: "boolean",
      width_px: 72,
    },
  ];

  const roadmapRecords = [
    {
      id: "rec-1",
      table_id: "tbl-roadmap",
      data: {
        title: "统一知识树与混合嵌套引擎",
        status: "已上线",
        tags: ["知识库", "PG17"],
        schedule: "2026-01-12 ~ 2026-02-05 | remind:2026-02-04 10:00",
        owner: "林然",
        customer_req: "跨层级知识嵌套|fdb://default/tables/tbl-customers/records/cust-1",
        story_points: 13,
        done: true,
      },
      body_markdown:
        "## 交付验收记录\n\n已完成 `workspace_nodes` 任意深度嵌套、收藏置顶同步与拖拽防环校验。\n\n- 单元测试覆盖率：94%\n- P95 树加载耗时：6.2ms",
      updated_at: "2026-03-20T09:30:00.000Z",
    },
    {
      id: "rec-2",
      table_id: "tbl-roadmap",
      data: {
        title: "多维表强类型字段与内联编辑",
        status: "进行中",
        tags: ["多维表", "NSH桌面"],
        schedule: "2026-02-08 ~ 2026-03-10",
        owner: "陈晨",
        customer_req:
          "跨层级知识嵌套|fdb://default/tables/tbl-customers/records/cust-1, 表格公式与汇总|fdb://default/tables/tbl-customers/records/cust-2",
        story_points: 13,
        done: false,
      },
      body_markdown:
        "## 字段规范\n\n支持 `multi_select` 色板标签、`date_range` 提醒、`member`、`relation`、`rollup` 与安全递归下降 `formula`。",
      updated_at: "2026-03-20T09:10:00.000Z",
    },
    {
      id: "rec-3",
      table_id: "tbl-roadmap",
      data: {
        title: "Refinery 合同摘要双面文件卡",
        status: "评审中",
        tags: ["Refinery", "知识库"],
        schedule: "2026-02-18 ~ 2026-03-15",
        owner: "苏晚",
        customer_req: "PDF合同自动提炼|fdb://default/tables/tbl-customers/records/cust-3",
        story_points: 8,
        done: false,
      },
      body_markdown: "支持在文档嵌入块和文件视图中一键切换「原件预览」与「Refinery 结构化摘要」。",
      updated_at: "2026-03-19T18:20:00.000Z",
    },
    {
      id: "rec-4",
      table_id: "tbl-roadmap",
      data: {
        title: "文档版本历史与原生 DiffView",
        status: "已上线",
        tags: ["知识库", "NSH桌面"],
        schedule: "2026-01-20 ~ 2026-02-14",
        owner: "周明远",
        customer_req: "文档修订对比回滚|fdb://default/tables/tbl-customers/records/cust-4",
        story_points: 8,
        done: true,
      },
      body_markdown: "接入 NSH 原生 `<DiffView>`，支持统一视图与分栏对比，并可一键恢复历史快照。",
      updated_at: "2026-03-19T14:00:00.000Z",
    },
    {
      id: "rec-5",
      table_id: "tbl-roadmap",
      data: {
        title: "多维表第五视图 Bento 仪表盘",
        status: "进行中",
        tags: ["多维表", "PG17"],
        schedule: "2026-03-01 ~ 2026-03-22",
        owner: "林然",
        customer_req: "表格公式与汇总|fdb://default/tables/tbl-customers/records/cust-2",
        story_points: 8,
        done: false,
      },
      body_markdown: "复用 BentoGrid 与服务端 `/aggregate` 聚合接口，实现实时统计卡片与分组柱状图。",
      updated_at: "2026-03-19T11:30:00.000Z",
    },
    {
      id: "rec-6",
      table_id: "tbl-roadmap",
      data: {
        title: "全媒体子插件与停用优雅降级",
        status: "评审中",
        tags: ["知识库", "NSH桌面"],
        schedule: "2026-03-05 ~ 2026-03-25",
        owner: "苏晚",
        customer_req: "音频转写会议合流|fdb://default/tables/tbl-customers/records/cust-3",
        story_points: 5,
        done: false,
      },
      body_markdown: "覆盖照片瀑布流、视频字幕轴、音频波形与空间白板，停用自动回退 core.kb 原件卡。",
      updated_at: "2026-03-18T17:45:00.000Z",
    },
    {
      id: "rec-7",
      table_id: "tbl-roadmap",
      data: {
        title: "单色线性图标库与 Nano Banana 封面",
        status: "已上线",
        tags: ["NSH桌面"],
        schedule: "2026-02-01 ~ 2026-02-19",
        owner: "陈晨",
        customer_req: "暗色主题高对比度|fdb://default/tables/tbl-customers/records/cust-4",
        story_points: 5,
        done: true,
      },
      body_markdown: "清零界面 Emoji，提供 5 大类单色线性图标和 6 张明暗适配预设封面。",
      updated_at: "2026-03-18T10:00:00.000Z",
    },
    {
      id: "rec-8",
      table_id: "tbl-roadmap",
      data: {
        title: "回收站还原与不可逆二次确认",
        status: "待排期",
        tags: ["知识库", "PG17"],
        schedule: "2026-03-24 ~ 2026-04-05",
        owner: "周明远",
        customer_req: "跨层级知识嵌套|fdb://default/tables/tbl-customers/records/cust-1",
        story_points: 3,
        done: false,
      },
      body_markdown: "软删除归档抽屉支持 IME 安全搜索、一键还原与行内二次确认永久清理。",
      updated_at: "2026-03-17T16:15:00.000Z",
    },
  ];

  const customersTableSummary = {
    id: "tbl-customers",
    space_id: "default",
    slug: "customer-voice",
    name: "客户原声需求池",
    record_count: 4,
    field_count: 3,
    updated_at: "2026-03-19T11:40:00.000Z",
  };

  const customersFields = [
    { id: "cf-title", key: "title", name: "客户诉求", field_type: "text", width_px: 220 },
    { id: "cf-votes", key: "votes", name: "票数", field_type: "number", width_px: 90 },
    {
      id: "cf-seg",
      key: "segment",
      name: "客户分层",
      field_type: "select",
      width_px: 120,
      options_json: { options: ["头部企业", "研发团队", "独立创作者"] },
    },
  ];

  const customersRecords = [
    {
      id: "cust-1",
      table_id: "tbl-customers",
      data: { title: "跨层级知识嵌套", votes: 18, segment: "头部企业" },
      updated_at: "2026-03-19T11:00:00.000Z",
    },
    {
      id: "cust-2",
      table_id: "tbl-customers",
      data: { title: "表格公式与汇总", votes: 14, segment: "研发团队" },
      updated_at: "2026-03-19T10:20:00.000Z",
    },
    {
      id: "cust-3",
      table_id: "tbl-customers",
      data: { title: "PDF合同自动提炼", votes: 11, segment: "头部企业" },
      updated_at: "2026-03-18T16:40:00.000Z",
    },
    {
      id: "cust-4",
      table_id: "tbl-customers",
      data: { title: "文档修订对比回滚", votes: 9, segment: "研发团队" },
      updated_at: "2026-03-18T09:10:00.000Z",
    },
  ];

  return {
    "GET */api/v1/plugins*": jsonResp({
      plugins: [
        { id: "core.workspace", module_id: "workspace", name: "工作区", enabled: true },
        { id: "core.kb", module_id: "kb", name: "知识库", enabled: true },
        { id: "core.tables", module_id: "tables", name: "多维表", enabled: true },
      ],
    }),
    "GET */api/v1/spaces/default/members*": jsonResp([
      { user_id: "u-1", display_name: "林然", email: "linran@fdbase.dev", role: "owner" },
      { user_id: "u-2", display_name: "陈晨", email: "chenchen@fdbase.dev", role: "admin" },
      { user_id: "u-3", display_name: "周明远", email: "mingyuan@fdbase.dev", role: "member" },
      { user_id: "u-4", display_name: "苏晚", email: "suwan@fdbase.dev", role: "member" },
    ]),
    "GET */api/v1/spaces/default/workspace/nodes/trash*": () => jsonResp({ nodes: trashNodes }),
    "POST */api/v1/spaces/default/workspace/nodes/*/restore*": (req) => {
      const parts = req.url.split("/");
      const id = parts[parts.length - 2] ?? "";
      const idx = trashNodes.findIndex((n) => n.id === id);
      if (idx >= 0) {
        const [restored] = trashNodes.splice(idx, 1);
        restored.archived_at = null;
        activeNodes.push(restored);
        return jsonResp(restored);
      }
      return jsonResp({ id, archived_at: null });
    },
    "DELETE */api/v1/spaces/default/workspace/nodes/*/permanent*": (req) => {
      const parts = req.url.split("/");
      const id = parts[parts.length - 2] ?? "";
      const idx = trashNodes.findIndex((n) => n.id === id);
      if (idx >= 0) trashNodes.splice(idx, 1);
      return jsonResp({ deleted: true });
    },
    "GET */api/v1/spaces/default/workspace/nodes*": () =>
      jsonResp({ nodes: [...activeNodes, ...trashNodes] }),
    "PATCH */api/v1/workspace/nodes/*": (req) => {
      const id = req.url.split("/").pop()?.split("?")[0] ?? "";
      const patch = JSON.parse(req.body || "{}") as Record<string, unknown>;
      const target = activeNodes.find((n) => n.id === id);
      if (target) Object.assign(target, patch);
      return jsonResp(target ?? { id, ...patch });
    },
    "POST */api/v1/spaces/default/workspace/nodes/reorder*": () =>
      jsonResp({ nodes: activeNodes }),
    "POST */api/v1/spaces/default/workspace/nodes*": (req) => {
      const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
      const created = {
        id: `wn-new-${activeNodes.length + 1}`,
        org_id: "org-fdbase",
        space_id: "default",
        parent_id: (body.parent_id as string | null) ?? null,
        position: 5000 + activeNodes.length * 100,
        provider_plugin: (body.provider_plugin as string) ?? "core.kb",
        node_kind: (body.node_kind as string) ?? "page",
        target_uri: (body.target_uri as string) ?? "fdb://default/page/doc-new",
        title_cache: (body.title_cache as string) ?? "未命名文档",
        icon: null,
        cover_url: null,
        cover_position: 0.5,
        is_pinned: false,
        archived_at: null,
        updated_at: "2026-03-20T12:00:00.000Z",
      };
      activeNodes.push(created);
      return jsonResp(created, 201);
    },
    "GET */api/v1/kb/folders*": jsonResp([]),
    "GET */api/v1/kb/documents?space_id=*": () => jsonResp(documents),
    "GET */api/v1/kb/documents/*": (req) => {
      const id = req.url.split("/kb/documents/")[1]?.split(/[/?]/)[0] ?? "";
      const found = documents.find((d) => d.id === id);
      return jsonResp(found ?? documents[0]);
    },
    "PATCH */api/v1/kb/documents/*": (req) => {
      const id = req.url.split("/kb/documents/")[1]?.split(/[/?]/)[0] ?? "";
      const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
      const found = documents.find((d) => d.id === id);
      if (found) Object.assign(found, body);
      return jsonResp(found ?? { id, ...body });
    },
    "POST */api/v1/kb/documents*": (req) => {
      const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
      const created = {
        id: `doc-new-${documents.length + 1}`,
        space_id: "default",
        folder_id: (body.folder_id as string | null) ?? null,
        title: (body.title as string) ?? "未命名文档",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: (body.content_md as string) ?? "",
        size_bytes: 0,
        version: 1,
        updated_at: "2026-03-20T12:00:00.000Z",
      };
      documents.push(created);
      return jsonResp(created, 201);
    },
    "GET */api/v1/spaces/default/kb/pages/*/versions/*": (req) => {
      const verId = req.url.split("/").pop()?.split("?")[0] ?? "ver-2";
      return jsonResp(versionDetails[verId] ?? versionDetails["ver-2"]);
    },
    "GET */api/v1/spaces/default/kb/pages/*/versions": () => jsonResp(versionSummaries),
    "POST */api/v1/spaces/default/kb/pages/*/versions/*/restore*": jsonResp({ restored: true }),
    "GET */api/v1/tables?space_id=*": () =>
      jsonResp([roadmapTableSummary, customersTableSummary]),
    "GET */api/v1/tables/tbl-roadmap": () =>
      jsonResp({ table: roadmapTableSummary, fields: roadmapFields }),
    "GET */api/v1/tables/tbl-customers": () =>
      jsonResp({ table: customersTableSummary, fields: customersFields }),
    "GET */api/v1/tables/tbl-roadmap/records*": () =>
      jsonResp({ records: roadmapRecords, total: roadmapRecords.length }),
    "GET */api/v1/tables/tbl-customers/records*": () =>
      jsonResp({ records: customersRecords, total: customersRecords.length }),
    "POST */api/v1/tables/tbl-roadmap/records*": (req) => {
      const body = JSON.parse(req.body || "{}") as { data?: Record<string, unknown> };
      const created = {
        id: `rec-${roadmapRecords.length + 1}`,
        table_id: "tbl-roadmap",
        data: body.data ?? { title: "新建交付项", status: "待排期", story_points: 3, done: false },
        body_markdown: "",
        updated_at: "2026-03-20T12:05:00.000Z",
      };
      roadmapRecords.push(created as (typeof roadmapRecords)[number]);
      return jsonResp(created, 201);
    },
    "PATCH */api/v1/tables/*/records/*": (req) => {
      const recId = req.url.split("/").pop()?.split("?")[0] ?? "";
      const body = JSON.parse(req.body || "{}") as {
        data?: Record<string, unknown>;
        body_markdown?: string;
      };
      const found = roadmapRecords.find((r) => r.id === recId);
      if (found) {
        if (body.data) found.data = { ...found.data, ...body.data };
        if (typeof body.body_markdown === "string") found.body_markdown = body.body_markdown;
      }
      return jsonResp(found ?? { id: recId });
    },
    "PATCH */api/v1/tables/*/views*": (req) => {
      const body = JSON.parse(req.body || "{}") as { views?: unknown[] };
      return jsonResp({ table_id: "tbl-roadmap", views: body.views ?? [] });
    },
    "POST */api/v1/tables/tbl-roadmap/aggregate*": (req) => {
      const body = JSON.parse(req.body || "{}") as { group_by?: string | null };
      if (body.group_by === "status") {
        return jsonResp({
          table_id: "tbl-roadmap",
          group_by: "status",
          rows: [
            { group: "已上线", metrics: { value: 26 } },
            { group: "进行中", metrics: { value: 21 } },
            { group: "评审中", metrics: { value: 13 } },
            { group: "待排期", metrics: { value: 3 } },
          ],
        });
      }
      return jsonResp({
        table_id: "tbl-roadmap",
        group_by: body.group_by ?? null,
        rows: [
          { group: "知识库", metrics: { value: 34 } },
          { group: "多维表", metrics: { value: 21 } },
          { group: "NSH桌面", metrics: { value: 31 } },
          { group: "Refinery", metrics: { value: 8 } },
        ],
      });
    },
    "GET */api/v1/canvases*": jsonResp({ canvases: [] }),
    "POST */api/v1/canvases*": jsonResp({ id: "canvas-local", revision: 1 }),
  };
}

describe("Workspace Showcase 1280x840 Real UI E2E & macOS Screenshot Suite", () => {
  test("drives Light Mode Workspace, Popovers, Trash, Starters, DiffView, Tables, Dashboard, Row-as-Page & Media Sub-Plugins", async () => {
    const app = await open("./WorkspaceShowcaseHarness.tsx", {
      platform: "macos",
      width: 1280,
      height: 840,
      locale: "zh-Hans-CN",
      colorScheme: "light",
      network: buildShowcaseNetwork({ flagshipCover: "preset:arch" }),
    });

    // ── Shot 01: Main Workspace Light (tree + 46px aligned topbar + cover + icon + rich page) ──
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-favorites-section");
    await app.waitFor("id:workspace-page-chrome");
    await app.waitFor("id:chrome-cover-banner");
    await app.waitFor("id:chrome-icon-display");
    await app.waitFor("id:pages-rich-editor");
    await app.waitFor("id:pages-inline-rich-cards");
    await app.waitFor("id:embed-table-card");
    expect(app.texts()).toContain("FDBase Q1 产品路线与知识中枢");
    await captureShot(app, "01-workspace-page-light.png");

    // ── Shot 02: Click topbar `+` -> CreateNodeMenu Popover (zero double-toggle, no Folder) ──
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-node-menu");
    await app.waitFor("id:workspace-create-page");
    await app.waitFor("id:workspace-create-table");
    await app.waitFor("id:workspace-create-file");
    expect(app.count("id:workspace-create-folder")).toBe(0);
    await captureShot(app, "02-create-menu-popover.png");

    // Close CreateNodeMenu cleanly
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.count("id:workspace-create-node-menu") === 0);

    // ── Shot 03: Open Trash Drawer showing 2 archived nodes + Restore/Delete ──
    await app.press("id:workspace-trash-btn");
    await app.waitFor("id:workspace-trash-drawer");
    await app.waitFor("id:workspace-trash-item-wn-trash-1");
    await app.waitFor("id:workspace-trash-item-wn-trash-2");
    await app.waitFor("id:workspace-trash-restore-wn-trash-1");
    await app.waitFor("id:workspace-trash-delete-wn-trash-1");
    await captureShot(app, "03-trash-drawer.png");

    await app.press("id:workspace-trash-close");
    await app.waitUntil(() => app.count("id:workspace-trash-drawer") === 0);

    // ── Shot 04: Open Monochrome 5-Category IconPickerPopover (zero Emoji) ──
    await app.press("id:chrome-icon-btn");
    await app.waitFor("id:icon-picker-popover");
    await app.waitFor("id:icon-picker-cat-engineering");
    await captureShot(app, "04-icon-picker.png");

    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.count("id:icon-picker-popover") === 0);

    // ── Shot 04b: Hover Cover Banner -> Open CoverPickerPopover (light/dark hints + random + crop slider) ──
    await app.hover("id:chrome-cover-banner");
    await app.waitFor("id:chrome-change-cover-btn");
    await app.press("id:chrome-change-cover-btn");
    await app.waitFor("id:cover-picker-popover");
    await app.waitFor("id:cover-picker-theme-filter");
    await app.waitFor("id:cover-picker-random-btn");
    await app.waitFor("id:cover-picker-crop-section");
    await captureShot(app, "04b-cover-picker.png");

    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.count("id:cover-picker-popover") === 0);

    // ── Shot 05: Switch to empty draft page 「新想法草稿」 -> EmptyPageStarter + expanded templates ──
    await app.press("id:workspace-node-wn-draft");
    await app.waitFor("id:empty-page-starter");
    await app.press("id:empty-starter-templates");
    await app.waitFor("id:empty-starter-template-picker");
    await app.waitFor("id:empty-starter-template-meeting-notes");
    await app.waitFor("id:empty-starter-template-project-spec");
    await app.waitFor("id:empty-starter-template-weekly-review");
    await captureShot(app, "05-empty-starter.png");

    // ── Shot 06: Switch back to Flagship Page -> Open native DiffView PageVersionHistoryModal ──
    await app.press("id:workspace-node-wn-flagship");
    await app.waitFor("id:chrome-cover-banner");
    await app.press("id:chrome-more-btn");
    await app.waitFor("id:chrome-more-version-history");
    await app.press("id:chrome-more-version-history");
    await app.waitFor("id:page-version-history-modal");
    await app.waitFor("id:version-history-item-ver-3");
    await app.waitFor("id:version-history-item-ver-2");
    await app.waitFor("id:version-history-item-ver-1");
    // Select v2 so native DiffView displays rich additions/deletions against v3 current content
    await app.press("id:version-history-item-ver-2");
    await app.waitFor("id:version-history-diff-view");
    await captureShot(app, "06-version-diff-history.png");

    await app.press("id:version-history-close");
    await app.waitUntil(() => app.count("id:page-version-history-modal") === 0);

    // ── Shot 07: Switch to Flagship Table 「Q1 核心交付路线图」 Grid + Strong Fields + AND/OR Filter & Multi-Sort + Inline `+ 新建` ──
    await app.press("id:workspace-node-wn-table-roadmap");
    await app.waitFor("id:tables-view");
    await app.waitFor("id:tables-grid-view");
    await app.waitFor("id:tables-datatable");
    await app.waitFor("id:tables-inline-new-row-footer");
    await app.press("id:tables-filter-toggle");
    await app.waitFor("id:tables-adv-filter-bar");
    await app.press("id:tables-adv-add-filter-btn");
    await app.waitFor("id:tables-adv-filter-group");
    await app.press("id:tables-adv-add-sort-btn");
    await captureShot(app, "07-tables-grid-filters.png");

    // ── Shot 08: Switch to 5th View "仪表盘" Dashboard Bento Cards ──
    await app.press("id:tables-filter-toggle");
    await app.press("id:tables-view-tab-dashboard");
    await app.waitFor("id:table-dashboard-view");
    await captureShot(app, "08-tables-dashboard.png");

    // ── Shot 08b: Switch back to Grid & open Row-as-Page Modal (3-mode switcher & properties) ──
    await app.press("id:tables-view-tab-grid");
    await app.waitFor("id:tables-grid-view");
    await app.press("id:tables-quick-inline-btn");
    await app.waitFor("id:tables-inline-open-sheet-btn");
    await app.press("id:tables-inline-open-sheet-btn");
    await app.waitFor("id:tables-row-mode-switcher");
    await app.waitFor("id:tables-row-sheet-body");
    // Exercise 3-mode switcher: Peek -> Center -> Full -> Peek (with settle waits for Dialog transitions)
    await app.press("id:tables-row-mode-center");
    await app.waitFor("id:tables-row-center-modal");
    await app.wait(220);
    await app.press("id:tables-row-mode-full");
    await app.waitFor("id:tables-row-full-page");
    await app.waitUntil(() => app.count("id:tables-row-center-modal") === 0);
    await app.wait(220);
    await app.press("id:tables-row-mode-peek");
    await app.waitUntil(() => app.count("id:tables-row-full-page") === 0);
    await app.waitFor("id:tables-row-sheet-body");
    await captureShot(app, "08b-tables-row-as-page.png");

    // Verify Escape reliably dismisses Row-as-Page in peek mode
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.count("id:tables-row-mode-switcher") === 0);

    // ── Shot 09: Showcase Media Sub-Plugins (Photos Masonry, Video Cues, Audio Waveform, Whiteboard + Disabled Fallback Card) ──
    await app.press("id:showcase-nav-media");
    await app.waitFor("id:showcase-media-scene");
    await app.waitFor("id:media-fallback-card-ext.videos");
    await app.waitFor("id:media-photos-view");
    await app.waitFor("id:media-videos-view");
    await app.waitFor("id:media-audio-view");
    await app.waitFor("id:media-whiteboard-view");
    await captureShot(app, "09-media-subplugins-fallback.png");
  }, 60_000);

  test("renders Main Workspace in authentic Dark Mode with high-contrast surfaces and dark cover preset", async () => {
    const app = await open("./WorkspaceShowcaseHarness.tsx", {
      platform: "macos",
      width: 1280,
      height: 840,
      locale: "zh-Hans-CN",
      colorScheme: "dark",
      network: buildShowcaseNetwork({ flagshipCover: "preset:fjord" }),
    });

    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-favorites-section");
    await app.waitFor("id:workspace-page-chrome");
    await app.waitFor("id:chrome-cover-banner");
    await app.waitFor("id:chrome-icon-display");
    await app.waitFor("id:pages-rich-editor");
    await app.waitFor("id:pages-inline-rich-cards");
    await captureShot(app, "10-workspace-dark-mode.png");
  }, 30_000);
});
