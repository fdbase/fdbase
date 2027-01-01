/**
 * Real macOS AppKit E2E Showcase & Visual Verification Suite for MemoryHub (`nsh/test`).
 *
 * Drives the REAL `MemoryView`, `MemoryGovernancePanel`, `MemoryVersionModal`,
 * `MemoryHotDocView`, `MemoryImportModal`, `ChatStreamPane`, and `MemoryInlineDistillModal`
 * via `MemoryShowcaseHarness.tsx` at 1280x840.
 *
 * - When `SHOWCASE_SHOT_DIR` is unset (default headless `nsh test`), skips `app.screenshot`
 *   so CI / local headless runs stay 100% green without writing files.
 * - When `SHOWCASE_SHOT_DIR` is set (e.g. `nsh test --target macos --headless`),
 *   captures 8 real 1280x840 PNGs and asserts every PNG is non-empty.
 */
import {
  type App,
  describe,
  expect,
  open,
  type StubRequest,
  type StubResponse,
  test,
} from "nsh/test";
import { BUILTIN_STRATEGY_PRESETS } from "./memoryGovernance";

const ENV_SHOT_DIR = (process.env.SHOWCASE_SHOT_DIR ?? "").trim().replace(/\/+$/, "");
const FALLBACK_SHOT_DIR = "build/memory-showcase-screenshots";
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
      code === "ERR_NSH_TEST_UNSUPPORTED" ||
      msg.includes("UNSUPPORTED") ||
      msg.includes("needs a real platform") ||
      msg.includes("--target")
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

interface ShowcaseMemoryRecord {
  id: string;
  space_id: string;
  kind: "fact" | "preference" | "decision" | "procedure" | "episode";
  tier: "hot_index" | "cold_note";
  topic_path: string;
  summary_line: string;
  version_rev: number;
  token_estimate: number;
  redaction_count?: number;
  author_kind: "user" | "agent_hitl" | "dream" | "import" | "system";
  provider_id: string;
  strategy_skill_slug: string;
  content: string;
  source_uri: string;
  source_label: string;
  tags: string[];
  pinned: boolean;
  stale: boolean;
  stale_reason?: string | null;
  created_at: string;
  updated_at: string;
}

function buildMemoryShowcaseNetwork(): Record<
  string,
  StubResponse | ((req: StubRequest) => StubResponse)
> {
  const entries: ShowcaseMemoryRecord[] = [
    {
      id: "mem-hot-1",
      space_id: "default",
      kind: "decision",
      tier: "hot_index",
      topic_path: "architecture/memory",
      summary_line: "PG17 单引擎真源与 version_rev 乐观锁",
      version_rev: 2,
      token_estimate: 108,
      author_kind: "user",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "FDBase MemoryHub 统一采用 PostgreSQL 17 作为唯一真源，零 SQLite 双库漂移，所有写操作强制携带 expected_rev 乐观锁与 30 天版本快照。",
      source_uri: "fdb://default/kb/doc-adr-0006",
      source_label: "ADR-0006 记忆分层架构",
      tags: ["pinned", "pg17", "adr-0006"],
      pinned: true,
      stale: false,
      created_at: "2026-03-10T08:00:00.000Z",
      updated_at: "2026-04-04T09:40:00.000Z",
    },
    {
      id: "mem-hot-2",
      space_id: "default",
      kind: "decision",
      tier: "hot_index",
      topic_path: "architecture/budget",
      summary_line: "热层 MEMORY.md 1200 tokens 软预算护栏",
      version_rev: 2,
      token_estimate: 96,
      author_kind: "dream",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "热层索引严格控制在 1200 tokens 软预算内（硬上限 1600），确保每次对话前缀稳定，最大化 Prompt Cache 命中率并避免上下文膨胀。",
      source_uri: "fdb://default/kb/doc-hot-budget",
      source_label: "热层预算治理规范",
      tags: ["pinned", "prompt-cache"],
      pinned: true,
      stale: false,
      created_at: "2026-03-14T11:20:00.000Z",
      updated_at: "2026-04-04T08:15:00.000Z",
    },
    {
      id: "mem-hot-3",
      space_id: "default",
      kind: "preference",
      tier: "hot_index",
      topic_path: "personal/preferences",
      summary_line: "中文工程汇报偏好与零废话风格",
      version_rev: 1,
      token_estimate: 84,
      author_kind: "user",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "技术评审与架构结论优先使用简洁中文要点，直接给出可执行命令、明确约束边界与量化指标，避免空泛套话。",
      source_uri: "fdb://default/manual/pref-style",
      source_label: "个人协作风格",
      tags: ["style", "zh-cn"],
      pinned: false,
      stale: false,
      created_at: "2026-03-18T09:10:00.000Z",
      updated_at: "2026-04-03T18:30:00.000Z",
    },
    {
      id: "mem-hot-4",
      space_id: "default",
      kind: "procedure",
      tier: "hot_index",
      topic_path: "security/compliance",
      summary_line: "入库前密钥自动脱敏与注入防御",
      version_rev: 2,
      token_estimate: 98,
      redaction_count: 2,
      author_kind: "import",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "所有外部导入与对话沉淀记忆均经过 redact_secrets 脱敏（已自动屏蔽 [REDACTED_API_KEY] 等 2 处凭据），禁止明文密钥与伪造系统标签入库。",
      source_uri: "fdb://default/kb/doc-security-redaction",
      source_label: "安全脱敏规范",
      tags: ["security", "redaction"],
      pinned: false,
      stale: false,
      created_at: "2026-03-22T14:00:00.000Z",
      updated_at: "2026-04-04T07:50:00.000Z",
    },
    {
      id: "mem-cold-1",
      space_id: "default",
      kind: "procedure",
      tier: "cold_note",
      topic_path: "personal/workflow",
      summary_line: "NSH 桌面端提交前必跑门禁命令",
      version_rev: 2,
      token_estimate: 76,
      author_kind: "user",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "修改 apps/NSH 任何 TSX 视图后，必须运行 `cd apps/NSH && nsh check && nsh test` 验证严格 TypeScript 与无头组件行为。",
      source_uri: "fdb://default/kb/doc-nsh-ci",
      source_label: "NSH 桌面端质量门禁",
      tags: ["nsh", "ci"],
      pinned: false,
      stale: false,
      created_at: "2026-03-20T10:00:00.000Z",
      updated_at: "2026-04-03T16:40:00.000Z",
    },
    {
      id: "mem-cold-2",
      space_id: "default",
      kind: "fact",
      tier: "cold_note",
      topic_path: "architecture/storage",
      summary_line: "双向墓碑机制防止已删记忆被 Dream 复活",
      version_rev: 1,
      token_estimate: 82,
      author_kind: "agent_hitl",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "用户删除记忆后会写入 content_fingerprint 墓碑记录；后续夜间 Dreaming 与外部导入扫描命中相同指纹时自动跳过，杜绝幽灵复活。",
      source_uri: "fdb://default/kb/doc-tombstone",
      source_label: "墓碑防复活设计",
      tags: ["tombstone", "dreaming"],
      pinned: false,
      stale: false,
      created_at: "2026-03-25T15:30:00.000Z",
      updated_at: "2026-04-02T14:20:00.000Z",
    },
    {
      id: "mem-cold-3",
      space_id: "default",
      kind: "episode",
      tier: "cold_note",
      topic_path: "product/roadmap",
      summary_line: "Q2 记忆体验 100x 打磨里程碑评审结论",
      version_rev: 1,
      token_estimate: 90,
      author_kind: "dream",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "Q2 重点完成 M5 策略治理面板、M6 对话内联溯源与批量审批、M7 外部记忆一键迁移向导以及 E7 五项北极星可观测指标闭环。",
      source_uri: "fdb://default/kb/doc-q2-roadmap",
      source_label: "Q2 产品路线评审",
      tags: ["roadmap", "m5-m7"],
      pinned: false,
      stale: false,
      created_at: "2026-03-28T09:00:00.000Z",
      updated_at: "2026-04-01T19:15:00.000Z",
    },
    {
      id: "mem-cold-4",
      space_id: "default",
      kind: "fact",
      tier: "cold_note",
      topic_path: "architecture/mcp",
      summary_line: "外部 MCP 记忆驱动熔断与离线降级协议",
      version_rev: 1,
      token_estimate: 88,
      author_kind: "system",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "切换至 External MCP 驱动后，若远端服务连续超时 3 次将自动降级为只读缓存提示，并在治理面板显示离线降级健康徽标。",
      source_uri: "fdb://default/kb/doc-mcp-driver",
      source_label: "MCP 驱动容错说明",
      tags: ["mcp", "fallback"],
      pinned: false,
      stale: false,
      created_at: "2026-03-29T13:45:00.000Z",
      updated_at: "2026-04-01T11:10:00.000Z",
    },
    {
      id: "mem-stale-1",
      space_id: "default",
      kind: "fact",
      tier: "cold_note",
      topic_path: "legacy/rag",
      summary_line: "旧版 RAG 向量检索端点与分片配置",
      version_rev: 2,
      token_estimate: 74,
      author_kind: "dream",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "旧版接口 `/api/v0/rag/query` 已下线，现统一迁移至 MemoryHub 混合召回端点 `/api/v1/spaces/{id}/memory/recall`。\n历史分片参数 `top_k=12` 不再适用。",
      source_uri: "fdb://default/kb/doc-rag-migration",
      source_label: "RAG 下线迁移记录",
      tags: ["legacy", "deprecated"],
      pinned: false,
      stale: true,
      stale_reason: "超过 90 天未命中且关联文档已归档",
      created_at: "2025-12-12T10:00:00.000Z",
      updated_at: "2026-01-05T09:00:00.000Z",
    },
    {
      id: "mem-stale-2",
      space_id: "default",
      kind: "procedure",
      tier: "cold_note",
      topic_path: "legacy/sync",
      summary_line: "早期本地 JSON 备份同步脚本说明",
      version_rev: 1,
      token_estimate: 68,
      author_kind: "import",
      provider_id: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      content:
        "早期通过手动脚本导出 `~/.fdbase/memory_dump.json` 进行跨设备同步，现已由 PG17 增量同步替代。",
      source_uri: "fdb://default/manual/legacy-sync",
      source_label: "旧版同步手册",
      tags: ["legacy", "sync"],
      pinned: false,
      stale: true,
      stale_reason: "被新版 PG17 实时同步策略替代",
      created_at: "2025-11-28T16:20:00.000Z",
      updated_at: "2025-12-20T14:00:00.000Z",
    },
  ];

  const versionSnapshots: Record<string, unknown[]> = {
    "mem-stale-1": [
      {
        id: "ver-stale-1-v2",
        entry_id: "mem-stale-1",
        version_rev: 2,
        content: entries.find((e) => e.id === "mem-stale-1")!.content,
        summary_line: "旧版 RAG 向量检索端点与分片配置",
        tier: "cold_note",
        topic_path: "legacy/rag",
        author_kind: "dream",
        change_reason: "Dreaming 标记旧端点下线并补充 recall 迁移路径",
        created_at: "2026-01-05T09:00:00.000Z",
      },
      {
        id: "ver-stale-1-v1",
        entry_id: "mem-stale-1",
        version_rev: 1,
        content:
          "旧版接口 `/api/v0/rag/query` 负责全文检索，默认分片参数 `top_k=12`。\n尚未接入 MemoryHub 混合召回。",
        summary_line: "初版 RAG 向量检索端点记录",
        tier: "hot_index",
        topic_path: "legacy/rag",
        author_kind: "user",
        change_reason: "初始录入",
        created_at: "2025-12-12T10:00:00.000Z",
      },
    ],
    "mem-hot-1": [
      {
        id: "ver-hot-1-v2",
        entry_id: "mem-hot-1",
        version_rev: 2,
        content: entries[0].content,
        summary_line: entries[0].summary_line,
        tier: "hot_index",
        topic_path: "architecture/memory",
        author_kind: "user",
        change_reason: "补充 expected_rev 乐观锁与 30 天版本快照要求",
        created_at: "2026-04-04T09:40:00.000Z",
      },
      {
        id: "ver-hot-1-v1",
        entry_id: "mem-hot-1",
        version_rev: 1,
        content: "FDBase MemoryHub 统一采用 PostgreSQL 17 作为唯一真源，零 SQLite 双库漂移。",
        summary_line: "PG17 单引擎真源决议",
        tier: "hot_index",
        topic_path: "architecture/memory",
        author_kind: "user",
        change_reason: "ADR-0006 评审立项",
        created_at: "2026-03-10T08:00:00.000Z",
      },
    ],
  };

  let dreamRuns = [
    {
      id: "dream-run-1",
      space_id: "default",
      status: "completed",
      trigger_reason: "夜间空闲整合 · Idle Nightly",
      added_count: 3,
      updated_count: 2,
      retired_count: 1,
      created_at: "2026-04-04T03:00:00.000Z",
    },
    {
      id: "dream-run-2",
      space_id: "default",
      status: "pending_hitl",
      trigger_reason: "企业合规批量审批 · HITL Batch",
      added_count: 2,
      updated_count: 1,
      retired_count: 0,
      created_at: "2026-04-04T09:30:00.000Z",
    },
    {
      id: "dream-run-3",
      space_id: "default",
      status: "tripped",
      trigger_reason: "大批量文档导入整理 · Auto Guard",
      added_count: 0,
      updated_count: 0,
      retired_count: 0,
      circuit_breaker_reason: "单轮变更超过 1/4（25%）熔断阈值，已自动中止保护热层",
      created_at: "2026-04-03T22:15:00.000Z",
    },
  ];

  let activeDriver: "pg17_builtin" | "external_mcp" = "pg17_builtin";
  let activeStrategySlug = "memory-default-personal";
  let personalOptIn = false;

  return {
    "GET */api/v1/spaces/default/memory/config": () =>
      jsonResp({
        space_id: "default",
        active_driver: "builtin.space",
        mcp_server_id: null,
        strategy_skill_slug: activeStrategySlug,
        memory_rev: 14,
        hot_token_cap: 1200,
        index_token_cap: 1600,
        updated_at: "2026-04-04T09:40:00.000Z",
      }),
    "GET */api/v1/spaces/default/memory/governance": () =>
      jsonResp({
        driver:
          activeDriver === "external_mcp"
            ? {
                driver: "external_mcp",
                healthy: true,
                mode: "online",
                label: "外部 MCP 记忆驱动",
                latency_ms: 18,
                endpoint: "mcp://localhost:9100",
                detail: "MCP 记忆桥接在线健康",
              }
            : {
                driver: "pg17_builtin",
                healthy: true,
                mode: "online",
                label: "PG17 内置真源",
                latency_ms: 4,
                endpoint: "local://pg17",
                detail: "PostgreSQL 17 单引擎真源已就绪",
              },
        strategy_slug: activeStrategySlug,
        personal_preference_opt_in: personalOptIn,
        strategies: [...BUILTIN_STRATEGY_PRESETS],
      }),
    "PATCH */api/v1/spaces/default/memory/driver": (req) => {
      const body = JSON.parse(req.body || "{}") as { driver?: "pg17_builtin" | "external_mcp" };
      activeDriver = body.driver === "external_mcp" ? "external_mcp" : "pg17_builtin";
      return jsonResp(
        activeDriver === "external_mcp"
          ? {
              driver: "external_mcp",
              healthy: true,
              mode: "online",
              label: "外部 MCP 记忆驱动",
              latency_ms: 18,
              endpoint: "mcp://localhost:9100",
            }
          : {
              driver: "pg17_builtin",
              healthy: true,
              mode: "online",
              label: "PG17 内置真源",
              latency_ms: 4,
              endpoint: "local://pg17",
            },
      );
    },
    "PATCH */api/v1/spaces/default/memory/strategy": (req) => {
      const body = JSON.parse(req.body || "{}") as { strategy_slug?: string };
      if (body.strategy_slug) activeStrategySlug = body.strategy_slug;
      return jsonResp({ strategy_slug: activeStrategySlug });
    },
    "PATCH */api/v1/users/me/memory-preferences": (req) => {
      const body = JSON.parse(req.body || "{}") as { personal_preference_opt_in?: boolean };
      personalOptIn = Boolean(body.personal_preference_opt_in);
      return jsonResp({ personal_preference_opt_in: personalOptIn });
    },
    "GET */api/v1/spaces/default/memory/dream-runs*": () => jsonResp({ runs: dreamRuns }),
    "POST */api/v1/spaces/default/memory/dream-runs/*/undo": (req) => {
      const parts = req.url.split("/");
      const runId = parts[parts.length - 2] ?? "dream-run-1";
      dreamRuns = dreamRuns.map((run) =>
        run.id === runId
          ? { ...run, status: "undone", undo_applied_at: "2026-04-04T10:30:00.000Z" }
          : run,
      );
      const updated = dreamRuns.find((r) => r.id === runId) ?? dreamRuns[0];
      return jsonResp(updated);
    },
    "GET */api/v1/spaces/default/memory/metrics": () =>
      jsonResp({
        recall_hit_rate_pct: 92.4,
        write_false_reject_rate_pct: 1.2,
        hot_tokens_used: 386,
        hot_token_cap: 1200,
        hot_utilization_pct: 32.2,
        prompt_cache_hit_rate_pct: 89.6,
        dream_adoption_rate_pct: 84.0,
        stale_count: 2,
      }),
    "POST */api/v1/spaces/default/memory/import": () =>
      jsonResp({
        imported_count: 2,
        dedup_skipped_count: 1,
        tombstone_skipped_count: 1,
        blocked_count: 1,
        redacted_line_count: 1,
      }),
    "POST */api/v1/spaces/default/memory/ingest": (req) => {
      const body = JSON.parse(req.body || "{}") as Partial<ShowcaseMemoryRecord>;
      const created: ShowcaseMemoryRecord = {
        id: `mem-new-${entries.length + 1}`,
        space_id: "default",
        kind: body.kind ?? "decision",
        tier: body.tier ?? "hot_index",
        topic_path: body.topic_path ?? "decisions/general",
        summary_line: body.summary_line ?? "对话沉淀记忆",
        version_rev: 1,
        token_estimate: 52,
        author_kind: "user",
        provider_id: "builtin.space",
        strategy_skill_slug: activeStrategySlug,
        content: body.content ?? "",
        source_uri: body.source_uri ?? "fdb://default/conversations/conv-mem-showcase#msg-a-1",
        source_label: body.source_label ?? "Chat #msg-a-1",
        tags: body.tags ?? [],
        pinned: false,
        stale: false,
        created_at: "2026-04-04T10:35:00.000Z",
        updated_at: "2026-04-04T10:35:00.000Z",
      };
      entries.unshift(created);
      return jsonResp(created, 201);
    },
    "GET */api/v1/spaces/default/memory/*/versions*": (req) => {
      const match = /\/memory\/([^/]+)\/versions/.exec(req.url);
      const entryId = match?.[1] ?? "mem-stale-1";
      return jsonResp(versionSnapshots[entryId] ?? versionSnapshots["mem-stale-1"]);
    },
    "POST */api/v1/spaces/default/memory/*/restore": (req) => {
      const match = /\/memory\/([^/]+)\/restore/.exec(req.url);
      const entryId = match?.[1] ?? "mem-stale-1";
      const found = entries.find((e) => e.id === entryId) ?? entries[0];
      return jsonResp({ ...found, version_rev: (found.version_rev ?? 1) + 1 });
    },
    "GET */api/v1/spaces/default/memory*": () => jsonResp(entries),
    "POST */api/v1/approvals/*/decide": (req) => {
      const match = /\/approvals\/([^/]+)\/decide/.exec(req.url);
      const approvalId = match?.[1] ?? "apr-dream-showcase-1";
      const body = JSON.parse(req.body || "{}") as { decision?: "approved" | "rejected" };
      return jsonResp({
        id: approvalId,
        title: "夜间整理发现 3 条高价值记忆提案",
        tool_name: "memory_dream_batch",
        payload_preview: "{}",
        status: body.decision ?? "approved",
        created_at: "2026-04-04T10:21:12.000Z",
      });
    },
  };
}

describe("MemoryHub Showcase 1280x840 Real UI E2E & macOS Screenshot Suite", () => {
  test("drives M1–M7 & E1–E7 MemoryView, Governance, Stale+Versions Diff, MEMORY.md Hot Doc, Import Risks/Report, and Chat Inline Loop", async () => {
    const app = await open("./MemoryShowcaseHarness.tsx", {
      platform: "macos",
      width: 1280,
      height: 840,
      locale: "zh-Hans-CN",
      colorScheme: "light",
      network: buildMemoryShowcaseNetwork(),
    });

    // ── Shot 01: Three-column MemoryView overview (hot budget, topic tree, hot/cold cards, stale/redacted badges, detail inspector) ──
    await app.waitFor("id:memory-view");
    await app.waitFor("id:memory-hot-tokens");
    await app.waitFor("id:memory-entry-mem-hot-1");
    await app.waitFor("id:memory-redacted-mem-hot-4");
    await app.waitFor("id:memory-stale-badge-mem-stale-1");
    await app.waitFor("id:memory-stale-badge-mem-stale-2");
    // Open right-hand detail inspector on the flagship hot entry
    await app.press("text:PG17 单引擎真源与 version_rev 乐观锁");
    await app.waitFor("id:memory-detail-inspector");
    await captureShot(app, "01-memory-3col-overview.png");

    // Close inspector so subsequent full-width panels have generous breathing room
    await app.press("id:memory-inspector-close");
    await app.waitUntil(() => app.count("id:memory-detail-inspector") === 0);

    // ── Shot 02: Expanded M5 + E7 Governance & North Star Metrics panel ──
    await app.press("id:memory-governance-toggle");
    await app.waitFor("id:memory-governance-panel");
    await app.waitFor("id:memory-driver-health");
    await app.waitFor("id:memory-policy-params");
    await app.waitFor("id:memory-optin-row");
    await app.waitFor("id:memory-dream-run-dream-run-1");
    await app.waitFor("id:memory-dream-run-dream-run-2");
    await app.waitFor("id:memory-dream-run-dream-run-3");
    await app.waitFor("id:memory-dream-undo-dream-run-1");
    // Expand E7 5 North Star metrics grid
    await app.press("id:memory-e7-metrics-toggle");
    await app.waitFor("id:memory-e7-metrics-grid");
    await captureShot(app, "02-memory-governance-panel.png");

    // Collapse governance panel before stale + version diff walkthrough
    await app.press("id:memory-governance-toggle");
    await app.waitUntil(() => app.count("id:memory-governance-panel") === 0);

    // ── Shot 03: Filter "stale only" + open 30-day Version History Diff modal ──
    await app.press("id:memory-stale-only");
    await app.waitFor("id:memory-entry-mem-stale-1");
    await app.waitFor("id:memory-entry-mem-stale-2");
    expect(app.count("id:memory-entry-mem-hot-1")).toBe(0);

    await app.press("id:memory-history-mem-stale-1");
    await app.waitFor("id:memory-version-dialog");
    await app.waitFor("id:memory-version-item-v2");
    await app.waitFor("id:memory-version-item-v1");
    await app.press("id:memory-version-diff-toggle-v1");
    await app.waitFor("id:memory-version-diff-v1");
    await captureShot(app, "03-memory-stale-and-versions.png");

    // Close version modal and restore all entries
    await app.press("id:memory-version-close-btn");
    await app.waitUntil(() => app.count("id:memory-version-dialog") === 0);
    await app.press("id:memory-stale-all");
    await app.waitFor("id:memory-entry-mem-hot-1");

    // ── Shot 04: Switch to MEMORY.md lossless hot-layer projection document view ──
    await app.press("id:memory-view-hot-doc");
    await app.waitFor("id:memory-hot-doc-view");
    await app.waitFor("id:memory-hot-doc-copy");
    expect(app.texts()).toContain("MEMORY.md");
    await captureShot(app, "04-memory-hot-doc.png");

    // Switch back to list view
    await app.press("id:memory-view-list");
    await app.waitFor("id:memory-entry-mem-hot-1");

    // ── Shot 05: Open M7 External Migration Import Wizard (grouped risks + redaction + injection block + truncation) ──
    await app.press("id:memory-import-open-btn");
    await app.waitFor("id:memory-import-dialog");
    await app.waitFor("id:memory-import-item-ext-claude-arch");
    await app.waitFor("id:memory-import-risks-ext-claude-arch");
    await app.waitFor("id:memory-import-item-ext-claude-md");
    await app.waitFor("id:memory-import-truncated-ext-claude-md");
    await app.waitFor("id:memory-import-risks-ext-claude-md");
    await app.waitFor("id:memory-import-item-ext-agents-md");
    await captureShot(app, "05-memory-import-risks.png");

    // ── Shot 06: Confirm import -> complete stats summary report ──
    await app.press("id:memory-import-confirm-btn");
    await app.waitFor("id:memory-import-report");
    await captureShot(app, "06-memory-import-report.png");

    // Close import modal
    await app.press("id:memory-import-cancel-btn");
    await app.waitUntil(() => app.count("id:memory-import-dialog") === 0);

    // ── Shot 07: Switch to Chat view -> expanded attribution capsule, bookkeeping details, partial-checked Dreaming HITL card ──
    await app.press("id:showcase-nav-chat");
    await app.waitFor("id:showcase-chat-stage");
    await app.waitFor("id:agent-msg-msg-a-1");

    // Expand 3-item attribution capsule
    await app.press("id:agent-msg-msg-a-1-mem-attr-toggle");
    await app.waitFor("id:agent-msg-msg-a-1-mem-attr-list");
    await app.waitFor("id:mem-attr-item-mem-hot-1");
    await app.waitFor("id:mem-attr-item-mem-hot-2");
    await app.waitFor("id:mem-attr-item-mem-cold-1");

    // Expand 2-item bookkeeping micro-hint
    await app.press("id:agent-msg-msg-a-1-bookkeeping-toggle");
    await app.waitFor("id:agent-msg-msg-a-1-bookkeeping-list");

    // Uncheck 3rd Dreaming proposal so HITL card shows partial selection (2/3)
    await app.waitFor("id:dream-batch-card-apr-dream-showcase-1");
    await app.waitFor("id:dream-proposal-prop-1");
    await app.waitFor("id:dream-proposal-prop-2");
    await app.waitFor("id:dream-proposal-prop-3");
    await app.press("id:dream-proposal-toggle-prop-3");
    await captureShot(app, "07-chat-inline-memory-loop.png");

    // ── Shot 08: Click "沉淀为记忆" in message action bar -> prefilled distill modal ──
    await app.press("id:agent-msg-msg-a-1-save-memory");
    await app.waitFor("id:memory-inline-distill-dialog");
    await app.waitFor("id:distill-content-input");
    await app.waitFor("id:distill-source-input");
    await captureShot(app, "08-chat-distill-modal.png");

    // Close distill modal cleanly
    await app.press("id:distill-cancel-btn");
    await app.waitUntil(() => app.count("id:memory-inline-distill-dialog") === 0);
  }, 60_000);
});
