/**
 * End-to-end headless UI tests for MemoryHub 3-column workbench (`MemoryView`).
 * Exercises real `/api/v1/spaces/{space_id}/memory/*` contracts via `nsh/test` network stubs.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

interface RawMemoryFixture {
  id: string;
  space_id: string;
  provider_id?: string;
  strategy_skill_slug?: string;
  kind: "fact" | "preference" | "decision" | "procedure" | "episode";
  tier: "hot_index" | "cold_note";
  topic_path?: string;
  summary_line?: string;
  version_rev: number;
  token_estimate: number;
  redaction_count?: number;
  author_kind: "user" | "agent_hitl" | "dream" | "import" | "system";
  content: string;
  source_uri?: string | null;
  source_label?: string | null;
  tags: string[];
  pinned?: boolean;
  created_at?: string;
  updated_at: string;
}

function createInitialEntries(): RawMemoryFixture[] {
  return [
    {
      id: "mem-1",
      space_id: "default",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default",
      kind: "decision",
      tier: "hot_index",
      topic_path: "decisions/desktop",
      summary_line: "采用原生 NSH 桌面架构",
      version_rev: 2,
      token_estimate: 42,
      redaction_count: 2,
      author_kind: "user",
      content: "全面使用原生 NSH 桌面架构。\n所有核心视图采用三栏 Tone UI。",
      source_uri: "fdb://default/kb/doc-1",
      source_label: "桌面端设计",
      tags: ["pinned", "architecture"],
      pinned: true,
      created_at: "2026-04-01T09:00:00.000Z",
      updated_at: "2026-04-02T09:00:00.000Z",
    },
    {
      id: "mem-2",
      space_id: "default",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default",
      kind: "decision",
      tier: "cold_note",
      topic_path: "decisions/auth",
      summary_line: "统一 OAuth2 令牌刷新",
      version_rev: 1,
      token_estimate: 68,
      redaction_count: 0,
      author_kind: "agent_hitl",
      content: "登录态统一由本地凭据库托管并自动刷新。",
      source_uri: "fdb://default/docs/adr-0006",
      source_label: "ADR-0006",
      tags: ["security"],
      pinned: false,
      created_at: "2026-04-01T10:00:00.000Z",
      updated_at: "2026-04-02T08:00:00.000Z",
    },
    {
      id: "mem-3",
      space_id: "default",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default",
      kind: "fact",
      tier: "cold_note",
      topic_path: "reference/pg17",
      summary_line: "便携 PG17 组件清单",
      version_rev: 1,
      token_estimate: 35,
      redaction_count: 0,
      author_kind: "system",
      content: "便携 PG17 包含 6 个核心可执行文件。",
      source_uri: "fdb://default/docs/adr-0003",
      source_label: "ADR-0003",
      tags: ["pg17"],
      pinned: false,
      created_at: "2026-04-01T12:00:00.000Z",
      updated_at: "2026-04-01T15:00:00.000Z",
    },
    {
      id: "mem-4",
      space_id: "default",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default",
      kind: "preference",
      tier: "cold_note",
      topic_path: "",
      summary_line: "",
      version_rev: 1,
      token_estimate: 20,
      redaction_count: 0,
      author_kind: "user",
      content: "默认使用简体中文回复并保留英文术语。",
      source_uri: "fdb://default/manual/1",
      source_label: "手动录入",
      tags: [],
      pinned: false,
      created_at: "2026-04-01T08:00:00.000Z",
      updated_at: "2026-04-01T11:00:00.000Z",
    },
  ];
}

function buildMemoryNetwork(opts?: {
  entries?: RawMemoryFixture[];
  config?: Record<string, unknown>;
  recallResponse?: Record<string, unknown>;
  onConfigPut?: (body: Record<string, unknown>) => void;
}) {
  const store = new Map<string, RawMemoryFixture>(
    (opts?.entries ?? createInitialEntries()).map((e) => [e.id, { ...e }]),
  );
  let currentConfig: Record<string, unknown> = {
    space_id: "default",
    active_driver: "builtin.space",
    mcp_server_id: null,
    strategy_skill_slug: "memory-default",
    memory_rev: 3,
    hot_token_cap: 1200,
    index_token_cap: 800,
    updated_at: "2026-04-02T09:00:00.000Z",
    ...(opts?.config ?? {}),
  };

  return {
    "GET */api/v1/spaces/default/memory/config": () => jsonResp(currentConfig),
    "PUT */api/v1/spaces/default/memory/config": (req: { body?: string }) => {
      const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      opts?.onConfigPut?.(payload);
      currentConfig = {
        ...currentConfig,
        ...payload,
        memory_rev: Number(currentConfig.memory_rev ?? 0) + 1,
        updated_at: "2026-04-02T12:00:00.000Z",
      };
      return jsonResp(currentConfig);
    },
    "GET */api/v1/spaces/default/memory/mem-1/versions*": jsonResp([
      {
        id: "ver-2",
        entry_id: "mem-1",
        version_rev: 2,
        content: "全面使用原生 NSH 桌面架构。\n所有核心视图采用三栏 Tone UI。",
        summary_line: "采用原生 NSH 桌面架构",
        tier: "hot_index",
        topic_path: "decisions/desktop",
        author_kind: "user",
        actor_user_id: null,
        change_reason: "升级三栏布局",
        created_at: "2026-04-02T09:00:00.000Z",
      },
      {
        id: "ver-1",
        entry_id: "mem-1",
        version_rev: 1,
        content: "全面使用原生 NSH 桌面架构。\n初始单栏草稿。",
        summary_line: "初始单栏架构",
        tier: "cold_note",
        topic_path: "decisions/desktop",
        author_kind: "agent_hitl",
        actor_user_id: null,
        change_reason: "初始记录",
        created_at: "2026-04-01T09:00:00.000Z",
      },
    ]),
    "POST */api/v1/spaces/default/memory/recall": () =>
      jsonResp(
        opts?.recallResponse ?? {
          active_driver: "builtin.space",
          external_fallback_notice: "外部 MCP 记忆服务暂不可用，已回退内置 PG17 召回",
          hits: [
            {
              entry: store.get("mem-2"),
              score: 0.92,
              matched_via: "hybrid",
            },
            {
              entry: store.get("mem-3"),
              score: 0.74,
              matched_via: "fts",
            },
          ],
        },
      ),
    "GET */api/v1/spaces/default/memory": () => jsonResp(Array.from(store.values())),
    "PATCH */api/v1/spaces/default/memory/*": (req: { url: string; body?: string }) => {
      const id = req.url.split("/").pop()?.split("?")[0] ?? "";
      const existing = store.get(id);
      if (!existing) return jsonResp({ error: "not found" }, 404);
      const patch = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      const updated: RawMemoryFixture = {
        ...existing,
        ...(typeof patch.content === "string" ? { content: patch.content } : {}),
        ...(typeof patch.summary_line === "string" ? { summary_line: patch.summary_line } : {}),
        ...(typeof patch.tier === "string" ? { tier: patch.tier as RawMemoryFixture["tier"] } : {}),
        ...(typeof patch.topic_path === "string" ? { topic_path: patch.topic_path } : {}),
        ...(Array.isArray(patch.tags) ? { tags: patch.tags as string[] } : {}),
        ...(typeof patch.pinned === "boolean" ? { pinned: patch.pinned } : {}),
        version_rev: existing.version_rev + 1,
        updated_at: "2026-04-02T12:30:00.000Z",
      };
      store.set(id, updated);
      return jsonResp(updated);
    },
    "DELETE */api/v1/spaces/default/memory/*": (req: { url: string }) => {
      const id = req.url.split("/").pop()?.split("?")[0] ?? "";
      store.delete(id);
      return jsonResp({ forgotten: true });
    },
  };
}

async function openMemoryWorkbench(network: Record<string, StubResponse | ((req: any) => StubResponse)>) {
  const app = await open("./workspace/WorkspaceTestHarness.tsx", {
    width: 1440,
    height: 900,
    locale: "zh-Hans-CN",
    network: {
      "GET */api/v1/kb/documents*": jsonResp([]),
      "GET */api/v1/tables*": jsonResp([]),
      "GET */api/v1/conversations*": jsonResp([]),
      ...network,
    },
  });
  await app.press("id:harness-nav-memory");
  await app.waitFor("id:memory-view");
  await app.waitFor("id:memory-entry-mem-1");
  return app;
}

describe("MemoryView 100x Workbench (E2E)", () => {
  test("filters by hierarchical topic tree (parent prefix, leaf, uncategorized), pinned scope, and resets filters on empty state", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());
    await app.waitFor("id:memory-sidebar-rail");

    // Parent prefix "decisions" matches both decisions/desktop (mem-1) and decisions/auth (mem-2)
    await app.press("id:memory-topic-node-decisions");
    expect(app.count("id:memory-entry-mem-1")).toBe(1);
    expect(app.count("id:memory-entry-mem-2")).toBe(1);
    expect(app.count("id:memory-entry-mem-3")).toBe(0);
    expect(app.count("id:memory-entry-mem-4")).toBe(0);

    // Leaf topic "decisions/auth" matches only mem-2
    await app.press("id:memory-topic-node-decisions/auth");
    expect(app.count("id:memory-entry-mem-1")).toBe(0);
    expect(app.count("id:memory-entry-mem-2")).toBe(1);

    // Uncategorized node matches only mem-4
    await app.press("id:memory-topic-uncategorized");
    expect(app.count("id:memory-entry-mem-4")).toBe(1);
    expect(app.count("id:memory-entry-mem-1")).toBe(0);

    // Combining uncategorized + pinned scope yields empty filtered state with Reset Filters CTA
    await app.press("id:memory-rail-scope-pinned");
    await app.waitFor("id:memory-reset-filters");
    expect(app.texts()).toContain("当前筛选条件下无匹配记忆");

    // Clicking Reset Filters restores all 4 entries
    await app.press("id:memory-reset-filters");
    await app.waitFor("id:memory-entry-mem-1");
    expect(app.count("id:memory-entry-mem-2")).toBe(1);
    expect(app.count("id:memory-entry-mem-3")).toBe(1);
    expect(app.count("id:memory-entry-mem-4")).toBe(1);

    // Pinned-only scope shows only mem-1
    await app.press("id:memory-rail-scope-pinned");
    expect(app.count("id:memory-entry-mem-1")).toBe(1);
    expect(app.count("id:memory-entry-mem-2")).toBe(0);
  });

  test("promotes cold entry to hot_index and demotes hot entry back to cold_note with live hot budget badge & toast updates", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());
    expect(app.texts()).toContain("热层 42/1200 tok");

    // Promote mem-2 (68 tok): 42 + 68 = 110 tok
    await app.press("id:memory-tier-toggle-mem-2");
    await app.waitFor("text:已提升至热层索引");
    await app.waitFor("text:热层 110/1200 tok");

    // Demote mem-1 (42 tok): 110 - 42 = 68 tok
    await app.press("id:memory-tier-toggle-mem-1");
    await app.waitFor("text:已迁入冷层主题");
    await app.waitFor("text:热层 68/1200 tok");
  });

  test("executes server-side recall search showing relevance %, matched_via channel, active driver, and external_fallback_notice", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());

    await app.press("id:memory-search-toggle");
    await app.waitFor("id:memory-search-input");
    await app.type("id:memory-search-input", "OAuth2 PG17");
    await app.submit("id:memory-search-input");

    await app.waitFor("id:memory-recall-banner");
    await app.waitFor("id:memory-recall-score-mem-2");
    const texts = app.texts();
    expect(texts).toContain("召回结果 · 2 条命中");
    expect(texts).toContain("驱动 builtin.space");
    expect(texts).toContain("外部 MCP 记忆服务暂不可用，已回退内置 PG17 召回");
    expect(texts).toContain("相关度 92%");
    expect(texts).toContain("通道 hybrid");
    expect(texts).toContain("相关度 74%");
    expect(texts).toContain("通道 fts");

    await app.press("id:memory-recall-clear");
    await app.waitFor("id:memory-entry-mem-1");
    expect(app.count("id:memory-recall-banner")).toBe(0);
  });

  test("switches to MEMORY.md hot-doc reader, copies full MEMORY.md to clipboard, and demotes entry inside doc view", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());

    await app.press("id:memory-view-hot-doc");
    await app.waitFor("id:memory-hot-doc-view");
    expect(app.texts()).toContain("MEMORY.md");
    expect(app.texts()).toContain("热层索引速览（MEMORY.md）");

    await app.press("id:memory-hot-doc-copy");
    await app.waitFor("text:已复制到剪贴板");
    const clip = app.clipboard();
    expect(clip).toContain("# MEMORY.md");
    expect(clip).toContain("全面使用原生 NSH 桌面架构。");

    // Demote the only hot entry from inside hot-doc view -> shows empty hot-doc state
    await app.press("id:memory-hot-doc-demote-mem-1");
    await app.waitFor("text:已迁入冷层主题");
    await app.waitFor("text:热层 0/1200 tok");
    await app.waitFor("text:当前暂无热层记忆，可将高频规则提升至热层索引");
  });

  test("opens right detail inspector displaying metadata (including redaction_count), copies content and Markdown", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());

    // Click entry body to open right detail inspector
    await app.press("text:全面使用原生 NSH 桌面架构。\n所有核心视图采用三栏 Tone UI。");
    await app.waitFor("id:memory-detail-inspector");

    const texts = app.texts();
    expect(texts).toContain("记忆详情");
    expect(texts).toContain("已脱敏 2 处");
    expect(texts).toContain("敏感脱敏");
    expect(texts).toContain("2");
    expect(texts).toContain("builtin.space");
    expect(texts).toContain("memory-default");

    await app.press("id:memory-inspector-copy-content");
    await app.waitFor("text:已复制到剪贴板");
    expect(app.clipboard()).toContain("全面使用原生 NSH 桌面架构。");

    await app.press("id:memory-inspector-copy-md");
    await app.waitFor("text:已复制到剪贴板");
    expect(app.clipboard()).toContain("`hot_index`");
    expect(app.clipboard()).toContain("redacted:2");

    await app.press("id:memory-inspector-close");
    expect(app.count("id:memory-detail-inspector")).toBe(0);
  });

  test("loads and saves GET/PUT /memory/config to update hot_token_cap and demotes hot entry from Hot-Layer Optimizer", async () => {
    const putPayloads: Record<string, unknown>[] = [];
    const app = await openMemoryWorkbench(
      buildMemoryNetwork({
        config: { hot_token_cap: 1600, index_token_cap: 900, strategy_skill_slug: "memory-default" },
        onConfigPut: (body) => putPayloads.push(body),
      }),
    );

    // Reflects real GET /memory/config hot_token_cap=1600
    expect(app.texts()).toContain("热层 42/1600 tok");

    await app.press("id:memory-config-btn");
    await app.waitFor("id:memory-config-sheet");

    // Demote mem-1 directly inside Hot-Layer Optimizer
    await app.press("id:memory-config-demote-mem-1");
    await app.waitFor("text:已迁入冷层主题");
    await app.waitFor("text:热层 0/1600 tok");

    // Update hot_token_cap to 2000 and save
    await app.clear("id:memory-config-hot-cap-input");
    await app.type("id:memory-config-hot-cap-input", "2000");
    await app.press("id:memory-config-save-btn");
    await app.waitFor("text:记忆策略配置已保存");
    await app.waitFor("text:热层 0/2000 tok");
    expect(putPayloads.length).toBe(1);
    expect(putPayloads[0].hot_token_cap).toBe(2000);
  });

  test("expands line-level diff in version history modal and executes bulk copy Markdown + bulk delete with Undo", async () => {
    const app = await openMemoryWorkbench(buildMemoryNetwork());

    // 1. Version history modal -> expand line-level diff for v1 vs current v2
    await app.press("id:memory-history-mem-1");
    await app.waitFor("id:memory-version-dialog");
    await app.waitFor("id:memory-version-diff-toggle-v1");
    await app.press("id:memory-version-diff-toggle-v1");
    await app.waitFor("id:memory-version-diff-v1");
    const diffTexts = app.texts();
    expect(diffTexts.some((line) => line.startsWith("- ") && line.includes("初始单栏草稿"))).toBe(true);
    expect(diffTexts.some((line) => line.startsWith("+ ") && line.includes("三栏 Tone UI"))).toBe(true);
    await app.press("id:memory-version-close-btn");

    // 2. Bulk selection mode -> select mem-1 & mem-2 -> batch copy Markdown -> batch delete + Undo
    await app.press("id:memory-bulk-toggle");
    await app.waitFor("id:memory-check-mem-1");
    await app.press("id:memory-check-mem-1");
    await app.press("id:memory-check-mem-2");
    await app.waitFor("id:memory-bulk-bar");
    expect(app.texts()).toContain("已选 2 条");

    await app.press("id:memory-bulk-copy");
    await app.waitFor("text:已复制到剪贴板");
    const bulkMd = app.clipboard();
    expect(bulkMd).toContain("全面使用原生 NSH 桌面架构。");
    expect(bulkMd).toContain("登录态统一由本地凭据库托管并自动刷新。");

    await app.press("id:memory-bulk-delete");
    await app.waitFor("text:已删除 2 条记忆");
    expect(app.count("id:memory-entry-mem-1")).toBe(0);
    expect(app.count("id:memory-entry-mem-2")).toBe(0);

    await app.waitFor("text:撤销");
    await app.press("text:撤销");
    await app.waitFor("id:memory-entry-mem-1");
    await app.waitFor("id:memory-entry-mem-2");
  });
});
