/**
 * High-coverage unit tests for the Bots workbench foundation layer:
 * - `botsI18n.ts` bilingual reactive translation & placeholder interpolation
 * - `botsData.ts` ZeroClaw presets, acp/pty engines, 3-tier RBAC, Cron humanization & predictor, SopGraph DAG validation
 * - `botsRealtimeState.ts` multi-bot draft/tool isolation, stale draft GC, incremental message merge,
 *   pending_approval attention protection, request race guard, and per-thread draft/queue buckets
 * - `botsRichHelpers.ts` `<think>` extraction, `tool_trace`/`trace` full payload parsing, cleanText stripping,
 *   user quote extraction, and local calendar-day date dividers
 */
import { describe, expect, test } from "nsh/test";
import { ApiError, apiClient } from "../../lib/api";
import { localePreference, setLocalePreference } from "../../lib/i18n";
import type { BotPluginBinding, BotThreadMessage } from "../../lib/types";
import {
  cancelBotThreadRun,
  postBotThreadMessageClean,
  serializeComposerAttachmentsForBot,
} from "./botsApiExt";
import {
  accessLevelToCapabilities,
  BOT_ROLE_PRESETS,
  capabilitiesToAccessLevel,
  computeAllowedToolsForBindings,
  computeNextCronRuns,
  EVENT_TRIGGER_TEMPLATES,
  formatHarnessEngineLabel,
  HARNESS_ENGINES,
  humanizeCronExpr,
  mergeComputeNodeOptions,
  normalizeAvailableComputeNodes,
  normalizeHarnessEngine,
  normalizeLocalHarnessBinding,
  parseSopGraph,
  serializeLocalHarnessBinding,
  serializeSopGraph,
  type SopGraphDoc,
  validateSopGraphClient,
} from "./botsData";
import { bt, btForLocale } from "./botsI18n";
import {
  dedupeEchoedHarnessStatusMarkdown,
  formatQuotedMessage,
  parseHarnessStatusBlock,
  parseMessageSegments,
  splitToolTraceSections,
} from "./messageRichParser";
import {
  clearThreadQueuedMessages,
  createRequestGuard,
  createThreadBucketStore,
  dequeueThreadMessage,
  draftKey,
  enqueueThreadMessage,
  getMaxMessageRev,
  getThreadDraft,
  mergeIncrementalMessages,
  pruneStaleDrafts,
  reduceDraftReplyDelta,
  reduceDraftThinkingDelta,
  reduceDraftToolStep,
  removeCompletedDraftsForThread,
  removeDraftsForThread,
  removeThreadQueuedMessage,
  setThreadDraft,
  shouldClearBotAttentionDot,
} from "./botsRealtimeState";
import {
  extractUserQuoteBlocks,
  insertDateDividers,
  isBotSummaryMessage,
  parseBotMessageContent,
} from "./botsRichHelpers";

describe("botsI18n bilingual switching & interpolation", () => {
  test("switches cleanly between zh-CN and en and interpolates {var} params", () => {
    const prev = localePreference();
    try {
      setLocalePreference("zh-CN", false);
      expect(bt("roster.filter.pendingApproval")).toBe("待审批");
      expect(bt("drawer.saved", { name: "研发搭子" })).toBe(
        "已保存 研发搭子 设定与权限",
      );
      expect(bt("sop.stepCount", { count: 4 })).toBe("SOP · 4 步");

      setLocalePreference("en", false);
      expect(bt("roster.filter.pendingApproval")).toBe("Needs Approval");
      expect(bt("drawer.saved", { name: "Dev Buddy" })).toBe(
        "Saved settings and permissions for Dev Buddy",
      );
      expect(bt("sop.stepCount", { count: 4 })).toBe("SOP · 4 steps");

      expect(btForLocale("zh-CN", "drawer.engine.zeroclaw")).toBe(
        "ZeroClaw（推荐）",
      );
      expect(btForLocale("en", "drawer.engine.zeroclaw")).toBe(
        "ZeroClaw (Recommended)",
      );
    } finally {
      setLocalePreference(prev, false);
    }
  });
});

describe("botsData presets, harnesses, RBAC, Cron & SopGraph", () => {
  test("defaults all role presets to zeroclaw with emoji & recommended capabilities, and supports acp/pty", () => {
    expect(HARNESS_ENGINES).toContain("acp");
    expect(HARNESS_ENGINES).toContain("pty");
    expect(normalizeHarnessEngine("acp")).toBe("acp");
    expect(normalizeHarnessEngine("PTY")).toBe("pty");
    expect(formatHarnessEngineLabel("zeroclaw", "recommended")).toBe(
      "ZeroClaw（推荐）",
    );

    for (const preset of BOT_ROLE_PRESETS) {
      expect(preset.defaultEngine).toBe("zeroclaw");
      expect(preset.harnessEngine).toBe("zeroclaw");
      expect(preset.avatarEmoji.length).toBeGreaterThan(0);
      expect(preset.recommendedCapabilities.length).toBeGreaterThan(0);
    }

    expect(accessLevelToCapabilities("read")).toEqual(["read"]);
    expect(accessLevelToCapabilities("write")).toEqual(["read", "write"]);
    expect(accessLevelToCapabilities("admin")).toEqual([
      "read",
      "write",
      "admin",
    ]);
    expect(capabilitiesToAccessLevel(["read"])).toBe("read");
    expect(capabilitiesToAccessLevel(["read", "write"])).toBe("write");
    expect(capabilitiesToAccessLevel(["*"])).toBe("admin");
    expect(EVENT_TRIGGER_TEMPLATES.length).toBe(4);
  });

  test("humanizeCronExpr covers >= 6 common patterns in zh-CN and en", () => {
    expect(humanizeCronExpr("*/15 * * * *", "zh-CN")).toBe("每 15 分钟");
    expect(humanizeCronExpr("*/15 * * * *", "en")).toBe("Every 15 minutes");

    expect(humanizeCronExpr("0 */2 * * *", "zh-CN")).toBe("每 2 小时整点");
    expect(humanizeCronExpr("0 */2 * * *", "en")).toBe(
      "Every 2 hours on the hour",
    );

    expect(humanizeCronExpr("0 * * * *", "zh-CN")).toBe("每小时整点");
    expect(humanizeCronExpr("30 9 * * *", "zh-CN")).toBe("每天 09:30");
    expect(humanizeCronExpr("30 9 * * *", "en")).toBe("Every day at 09:30");

    expect(humanizeCronExpr("0 9 * * 1-5", "zh-CN")).toBe(
      "每个工作日（周一至周五）09:00",
    );
    expect(humanizeCronExpr("0 9 * * 1-5", "en")).toBe(
      "Weekdays (Mon–Fri) at 09:00",
    );

    expect(humanizeCronExpr("0 10 * * 1", "zh-CN")).toBe("每周一 10:00");
    expect(humanizeCronExpr("0 10 * * 1", "en")).toBe("Every Monday at 10:00");

    expect(humanizeCronExpr("15 8 1 * *", "zh-CN")).toBe("每月 1 日 08:15");
    expect(humanizeCronExpr("15 8 1 * *", "en")).toBe(
      "Monthly on day 1 at 08:15",
    );

    expect(humanizeCronExpr("invalid cron", "zh-CN")).toBe("");
  });

  test("computeNextCronRuns predicts exact future UTC run timestamps", () => {
    const base = new Date(Date.UTC(2026, 5, 15, 10, 7, 45)); // 2026-06-15 10:07:45 UTC
    const runs = computeNextCronRuns("*/15 * * * *", 3, base, true);
    expect(runs.map((d) => d.toISOString())).toEqual([
      "2026-06-15T10:15:00.000Z",
      "2026-06-15T10:30:00.000Z",
      "2026-06-15T10:45:00.000Z",
    ]);

    // Friday 10:00 UTC -> Monday 09:00 UTC for weekdays 0 9 * * 1-5
    const fri = new Date(Date.UTC(2026, 5, 12, 10, 0, 0));
    const weekdayRuns = computeNextCronRuns("0 9 * * 1-5", 2, fri, true);
    expect(weekdayRuns.map((d) => d.toISOString())).toEqual([
      "2026-06-15T09:00:00.000Z",
      "2026-06-16T09:00:00.000Z",
    ]);

    // Impossible date returns empty list
    expect(computeNextCronRuns("0 0 31 2 *", 3, base, true)).toEqual([]);
  });

  test("validateSopGraphClient detects valid DAG, edges misuse, cycles, isolated nodes, forbidden tools, and whitelist violations", () => {
    const bindings: BotPluginBinding[] = [
      {
        id: "b-1",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "core.workspace",
        plugin_driver: "core",
        allowed_capabilities: ["read"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-04-01T00:00:00Z",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];
    const allowed = computeAllowedToolsForBindings(bindings);
    expect(allowed).toContain("core.workspace.search");
    expect(allowed).not.toContain("core.tables.write");

    // 1. Valid DAG
    const validDoc: SopGraphDoc = {
      nodes: [
        { step: 1, title: "检索文档", tool: "core.workspace.search" },
        { step: 2, title: "生成摘要" },
      ],
      wires: [{ from_step: 1, to_step: 2, flow_role: "sequence" }],
    };
    const serialized = serializeSopGraph(validDoc);
    const parsed = parseSopGraph(serialized);
    expect(parsed.error).toBeUndefined();
    expect(parsed.doc).not.toBeNull();
    expect(validateSopGraphClient(validDoc, allowed).valid).toBe(true);

    // 2. edges instead of wires
    const edgesRes = validateSopGraphClient({
      nodes: [{ step: 1, title: "Step 1" }],
      edges: [{ from_step: 1, to_step: 2 }],
    });
    expect(edgesRes.valid).toBe(false);
    expect(edgesRes.errors.some((e) => e.code === "edges_not_allowed")).toBe(
      true,
    );

    // 3. Cycle detection
    const cyclicDoc: SopGraphDoc = {
      nodes: [
        { step: 1, title: "A" },
        { step: 2, title: "B" },
      ],
      wires: [
        { from_step: 1, to_step: 2, flow_role: "sequence" },
        { from_step: 2, to_step: 1, flow_role: "sequence" },
      ],
    };
    const cyclicRes = validateSopGraphClient(cyclicDoc);
    expect(cyclicRes.valid).toBe(false);
    expect(cyclicRes.errors.some((e) => e.code === "cycle_detected")).toBe(true);

    // 4. Isolated node
    const isolatedDoc: SopGraphDoc = {
      nodes: [
        { step: 1, title: "A" },
        { step: 2, title: "B" },
        { step: 3, title: "C" },
      ],
      wires: [{ from_step: 1, to_step: 2, flow_role: "sequence" }],
    };
    const isolatedRes = validateSopGraphClient(isolatedDoc);
    expect(isolatedRes.valid).toBe(false);
    expect(isolatedRes.errors.some((e) => e.code === "isolated_nodes")).toBe(
      true,
    );

    // 5. Forbidden host tool
    const forbiddenDoc: SopGraphDoc = {
      nodes: [{ step: 1, title: "危险命令", tool: "run_shell" }],
      wires: [],
    };
    const forbiddenRes = validateSopGraphClient(forbiddenDoc);
    expect(forbiddenRes.valid).toBe(false);
    expect(forbiddenRes.errors.some((e) => e.code === "forbidden_tool")).toBe(
      true,
    );

    // 6. Unauthorized tool against bot whitelist
    const unauthDoc: SopGraphDoc = {
      nodes: [{ step: 1, title: "写入台账", tool: "core.tables.write" }],
      wires: [],
    };
    const unauthRes = validateSopGraphClient(unauthDoc, allowed);
    expect(unauthRes.valid).toBe(false);
    expect(unauthRes.errors.some((e) => e.code === "unauthorized_tool")).toBe(
      true,
    );
  });
});

describe("botsRealtimeState reducers, GC, merge, guard & buckets", () => {
  test("isolates multi-bot tool steps & drafts in the same thread and prunes stale drafts", () => {
    let drafts = reduceDraftToolStep(
      {},
      {
        space_id: "s1",
        thread_id: "th-1",
        bot_id: "bot-a",
        bot_slug: "alpha",
        tool_name: "core.workspace.search",
        summary: "Alpha searching KB",
        status: "running",
      },
      1000,
    );
    drafts = reduceDraftToolStep(
      drafts,
      {
        space_id: "s1",
        thread_id: "th-1",
        bot_id: "bot-b",
        bot_slug: "beta",
        tool_name: "core.tables.query",
        summary: "Beta querying table",
        status: "running",
      },
      2000,
    );

    expect(drafts[draftKey("th-1", "bot-a")].steps.length).toBe(1);
    expect(drafts[draftKey("th-1", "bot-a")].steps[0].toolName).toBe(
      "core.workspace.search",
    );
    expect(drafts[draftKey("th-1", "bot-b")].steps.length).toBe(1);
    expect(drafts[draftKey("th-1", "bot-b")].steps[0].toolName).toBe(
      "core.tables.query",
    );

    // Thinking + reply delta on bot-a
    drafts = reduceDraftThinkingDelta(
      drafts,
      {
        space_id: "s1",
        room_id: "th-1",
        thread_id: "th-1",
        bot_id: "bot-a",
        delta: "先查知识库",
        done: false,
      },
      2500,
    );
    drafts = reduceDraftReplyDelta(
      drafts,
      {
        space_id: "s1",
        thread_id: "th-1",
        bot_id: "bot-a",
        bot_slug: "alpha",
        bot_name: "Alpha",
        delta: "结论如下",
        done: true,
      },
      3000,
    );
    expect(drafts[draftKey("th-1", "bot-a")].thinking_done).toBe(true);
    expect(drafts[draftKey("th-1", "bot-a")].done).toBe(true);

    // removeCompletedDraftsForThread removes only done drafts
    const afterDoneClean = removeCompletedDraftsForThread(drafts, "th-1");
    expect(afterDoneClean[draftKey("th-1", "bot-a")]).toBeUndefined();
    expect(afterDoneClean[draftKey("th-1", "bot-b")]).toBeDefined();

    // Stale draft GC at now=35_000 (ttl=30_000) drops bot-b (updated_at=2000)
    const pruned = pruneStaleDrafts(afterDoneClean, 35_000, 30_000);
    expect(Object.keys(pruned).length).toBe(0);

    // removeDraftsForThread clears everything for th-1
    expect(Object.keys(removeDraftsForThread(drafts, "th-1")).length).toBe(0);
  });

  test("merges incremental messages deduplicating by id and sorting by rev", () => {
    const mk = (id: string, rev: number, content: string): BotThreadMessage => ({
      id,
      org_id: "org-1",
      thread_id: "th-1",
      sender_type: "bot",
      sender_bot_id: "bot-a",
      content,
      mentioned_bot_slugs: [],
      is_summary: false,
      rev,
      created_at: `2026-04-02T10:0${rev}:00Z`,
    });

    const existing = [mk("m2", 2, "old-2"), mk("m1", 1, "one")];
    const incoming = [mk("m3", 3, "three"), mk("m2", 2, "updated-2")];
    const merged = mergeIncrementalMessages(existing, incoming);

    expect(merged.map((m) => `${m.id}:${m.content}`)).toEqual([
      "m1:one",
      "m2:updated-2",
      "m3:three",
    ]);
    expect(getMaxMessageRev(merged)).toBe(3);
    expect(getMaxMessageRev([])).toBe(0);
  });

  test("protects pending_approval attention dot on thread_opened and clears on approval_resolved", () => {
    expect(shouldClearBotAttentionDot("unread", "thread_opened")).toBe(true);
    expect(shouldClearBotAttentionDot("failed", "thread_opened")).toBe(true);
    expect(shouldClearBotAttentionDot("pending_approval", "thread_opened")).toBe(
      false,
    );
    expect(
      shouldClearBotAttentionDot("pending_approval", "approval_resolved"),
    ).toBe(true);
    expect(shouldClearBotAttentionDot("pending_approval", "manual")).toBe(true);
    expect(shouldClearBotAttentionDot("none", "manual")).toBe(false);
  });

  test("createRequestGuard aborts previous request and invalidates stale seq", () => {
    const guard = createRequestGuard();
    const first = guard.next();
    expect(guard.isCurrent(first.seq)).toBe(true);
    expect(first.signal.aborted).toBe(false);

    const second = guard.next();
    expect(first.signal.aborted).toBe(true);
    expect(guard.isCurrent(first.seq)).toBe(false);
    expect(guard.isCurrent(second.seq)).toBe(true);
    expect(second.signal.aborted).toBe(false);

    guard.abort();
    expect(second.signal.aborted).toBe(true);
    expect(guard.isCurrent(second.seq)).toBe(false);
  });

  test("isolates composer drafts and queued messages per threadId", () => {
    let drafts = setThreadDraft({}, "th-1", "草稿一");
    drafts = setThreadDraft(drafts, "th-2", "草稿二");
    expect(getThreadDraft(drafts, "th-1")).toBe("草稿一");
    expect(getThreadDraft(drafts, "th-2")).toBe("草稿二");
    drafts = setThreadDraft(drafts, "th-1", "");
    expect(getThreadDraft(drafts, "th-1")).toBe("");
    expect(getThreadDraft(drafts, "th-2")).toBe("草稿二");

    let queues = enqueueThreadMessage({}, "th-1", "第一条", "q1", 100);
    queues = enqueueThreadMessage(queues, "th-1", "第二条", "q2", 200);
    queues = enqueueThreadMessage(queues, "th-2", "别的群消息", "q3", 300);

    const removed = removeThreadQueuedMessage(queues, "th-1", "q2");
    expect(removed["th-1"].map((m) => m.id)).toEqual(["q1"]);
    expect(removed["th-2"].map((m) => m.id)).toEqual(["q3"]);

    const deq = dequeueThreadMessage(removed, "th-1");
    expect(deq.item?.text).toBe("第一条");
    expect(deq.queues["th-1"]).toBeUndefined();
    expect(deq.queues["th-2"].length).toBe(1);

    const cleared = clearThreadQueuedMessages(deq.queues, "th-2");
    expect(cleared["th-2"]).toBeUndefined();

    const store = createThreadBucketStore<number>({ "th-1": 42 });
    expect(store.get("th-1")).toBe(42);
    store.set("th-2", 99);
    expect(store.snapshot()).toEqual({ "th-1": 42, "th-2": 99 });
  });
});

describe("botsRichHelpers message parsing, quotes & date dividers", () => {
  test("extracts <think>, parses tool_trace & trace with full metadata, preserves code fence meta, and strips cleanText", () => {
    const raw = [
      "<think>先检查知识库权限，再读取变更日志。</think>",
      "```tool_trace",
      JSON.stringify([
        {
          tool_name: "core.workspace.search",
          summary: "检索发布规范",
          status: "completed",
          args: { query: "release" },
          output: { hits: 2 },
          duration_ms: 145,
        },
      ]),
      "```",
      "```trace",
      JSON.stringify({
        tool_name: "core.tables.write",
        summary: "写入发布台账",
        approval_id: "apr-77",
        error: "waiting approval",
      }),
      "```",
      "@dev-buddy 已完成核对，代码示例：",
      '```ts title="foo.ts"',
      "export const ready = true;",
      "```",
    ].join("\n");

    const parsed = parseBotMessageContent(raw);
    expect(parsed.thinking).toBe("先检查知识库权限，再读取变更日志。");
    expect(parsed.thinkingUnclosed).toBe(false);
    expect(parsed.toolSteps.length).toBe(2);
    expect(parsed.toolSteps[0].args).toEqual({ query: "release" });
    expect(parsed.toolSteps[0].output).toEqual({ hits: 2 });
    expect(parsed.toolSteps[0].durationMs).toBe(145);
    expect(parsed.toolSteps[1].approvalId).toBe("apr-77");
    expect(parsed.toolSteps[1].error).toBe("waiting approval");

    const codeSeg = parsed.segments.find((s) => s.kind === "code");
    expect(codeSeg?.kind).toBe("code");
    if (codeSeg?.kind === "code") {
      expect(codeSeg.language).toBe("ts");
      expect(codeSeg.meta).toBe('title="foo.ts"');
    }

    expect(parsed.cleanText).not.toContain("<think>");
    expect(parsed.cleanText).not.toContain("tool_trace");
    expect(parsed.cleanText).not.toContain("apr-77");
    expect(parsed.cleanText).toContain("@dev-buddy 已完成核对");
    expect(parsed.mentions).toEqual(["dev-buddy"]);

    // Streaming unclosed <think>
    const streaming = parseBotMessageContent("<think>正在推理中…");
    expect(streaming.thinking).toBe("正在推理中…");
    expect(streaming.thinkingUnclosed).toBe(true);
    expect(streaming.cleanText).toBe("");
  });

  test("extracts user quote blocks, inserts local date dividers, and detects summary messages", () => {
    const q = extractUserQuoteBlocks(
      "> 研发搭子：请核对 OpenAPI\n\n好的，我现在检查。",
    );
    expect(q.quotes).toEqual(["研发搭子：请核对 OpenAPI"]);
    expect(q.body).toBe("好的，我现在检查。");

    const now = new Date(2026, 3, 10, 15, 0, 0); // 2026-04-10 local
    const msgs = [
      { id: "m1", created_at: new Date(2026, 3, 8, 9, 0, 0).toISOString() },
      { id: "m2", created_at: new Date(2026, 3, 9, 10, 0, 0).toISOString() },
      { id: "m3", created_at: new Date(2026, 3, 10, 11, 0, 0).toISOString() },
      { id: "m4", created_at: new Date(2026, 3, 10, 12, 0, 0).toISOString() },
    ];
    const zhItems = insertDateDividers(msgs, "zh-CN", now);
    const zhDividers = zhItems
      .filter((item) => item.kind === "divider")
      .map((item) => (item.kind === "divider" ? item.label : ""));
    expect(zhDividers).toEqual(["4月8日", "昨天", "今天"]);

    const enItems = insertDateDividers(msgs, "en", now);
    const enDividers = enItems
      .filter((item) => item.kind === "divider")
      .map((item) => (item.kind === "divider" ? item.label : ""));
    expect(enDividers).toEqual(["Apr 8", "Yesterday", "Today"]);

    const summaryMsg: BotThreadMessage = {
      id: "ms-1",
      org_id: "org-1",
      thread_id: "th-1",
      sender_type: "bot",
      sender_bot_id: "bot-dev",
      content: "总结",
      mentioned_bot_slugs: [],
      is_summary: true,
      rev: 5,
      created_at: now.toISOString(),
    };
    expect(isBotSummaryMessage(summaryMsg)).toBe(true);
    expect(isBotSummaryMessage({ ...summaryMsg, is_summary: false })).toBe(
      false,
    );
  });
});

describe("unified LocalHarnessBinding, available_nodes, harness_status & attachments", () => {
  test("serializes and normalizes unified LocalHarnessBinding with worktree_mode and max_concurrent_tasks", () => {
    const serialized = serializeLocalHarnessBinding({
      enabled: true,
      harness: "claude",
      computeNodeId: " desktop-mac-studio ",
      workspaceDir: " /Users/dev/fdbase ",
      fallbackToCloud: false,
      worktreeMode: "always",
      maxConcurrentTasks: 24,
    });
    expect(serialized).toEqual({
      harness: "claude",
      compute_node_id: "desktop-mac-studio",
      workspace_dir: "/Users/dev/fdbase",
      fallback_to_cloud: false,
      worktree_mode: "always",
      max_concurrent_tasks: 16,
    });

    const autoMatch = serializeLocalHarnessBinding({
      enabled: true,
      harness: "zeroclaw",
      computeNodeId: "   ",
      workspaceDir: "",
      fallbackToCloud: true,
      worktreeMode: "side_by_side",
      maxConcurrentTasks: 0,
    });
    expect(autoMatch).toEqual({
      harness: "zeroclaw",
      fallback_to_cloud: true,
      worktree_mode: "side_by_side",
      max_concurrent_tasks: 1,
    });

    const normalized = normalizeLocalHarnessBinding({
      harness: "codex",
      compute_node_id: "mac-mini",
      workspace_dir: "apps/NSH",
      fallback_to_cloud: true,
      worktree_mode: "off",
      max_concurrent_tasks: 5,
    });
    expect(normalized).toEqual({
      harness: "codex",
      compute_node_id: "mac-mini",
      workspace_dir: "apps/NSH",
      fallback_to_cloud: true,
      worktree_mode: "off",
      max_concurrent_tasks: 5,
    });
  });

  test("normalizes and sorts available_nodes online-first and merges fallbacks cleanly", () => {
    const nodes = normalizeAvailableComputeNodes([
      {
        slug: "linux-box",
        name: "Linux Build Box",
        online: false,
        allowed_roots: ["/srv/work"],
        installed_harnesses: ["zeroclaw"],
      },
      {
        slug: "desktop-mac-studio",
        name: "Mac Studio",
        online: true,
        capabilities: ["exec", "git"],
        allowed_roots: ["/Users/dev/fdbase", "/Users/dev/fdbase", "services/api"],
        installed_harnesses: ["zeroclaw", "claude"],
        last_seen_at: "2026-04-02T10:00:00Z",
      },
    ]);
    expect(nodes.map((n) => n.slug)).toEqual(["desktop-mac-studio", "linux-box"]);
    expect(nodes[0].allowed_roots).toEqual(["/Users/dev/fdbase", "services/api"]);
    expect(nodes[0].installed_harnesses).toEqual(["zeroclaw", "claude"]);

    const merged = mergeComputeNodeOptions(nodes, ["desktop-mac-studio", "extra-node"]);
    expect(merged.map((n) => n.slug)).toContain("extra-node");
    expect(merged.find((n) => n.slug === "desktop-mac-studio")?.name).toBe("Mac Studio");
  });

  test("parses harness_status fences without leaking raw JSON and dedupes echoed notice lines", () => {
    const noticeMsg =
      "本地算力节点「desktop-mac-studio」(zeroclaw) 当前离线，已自动降级为云端执行。";
    const payload = JSON.stringify({
      routing_mode: "fallback_to_cloud",
      harness: "zeroclaw",
      compute_node_id: "desktop-mac-studio",
      node_online: false,
      fallback_to_cloud: true,
      message: noticeMsg,
    });
    const md = `\`\`\`harness_status\n${payload}\n\`\`\`\n\n> ${noticeMsg}\n\n已完成云端分析。`;

    const parsed = parseHarnessStatusBlock(payload);
    expect(parsed).toEqual({
      routingMode: "fallback_to_cloud",
      harness: "zeroclaw",
      computeNodeId: "desktop-mac-studio",
      nodeOnline: false,
      fallbackToCloud: true,
      message: noticeMsg,
    });
    // Truncated streaming JSON must not leak raw JSON
    expect(parseHarnessStatusBlock('{"routing_mode":"fallback')).toBeNull();

    const segments = parseMessageSegments(md);
    expect(segments[0].kind).toBe("harness_status");
    expect(segments.some((s) => s.kind === "code")).toBe(false);

    const sections = splitToolTraceSections(md);
    expect(sections[0].kind).toBe("harness_status");

    const deduped = dedupeEchoedHarnessStatusMarkdown(md);
    expect(deduped).not.toContain(`> ${noticeMsg}`);
    expect(deduped).toContain("已完成云端分析。");

    const quoted = formatQuotedMessage("研发搭子", md);
    expect(quoted).not.toContain("routing_mode");
    expect(quoted).toContain("已完成云端分析。");
  });

  test("serializes ComposerAttachment items for PostBotThreadMessageRequest.attachments", () => {
    const serialized = serializeComposerAttachmentsForBot([
      {
        name: "schema.sql",
        mimeType: "application/sql",
        sizeBytes: 128,
        textContent: "CREATE TABLE items (id UUID PRIMARY KEY);",
        status: "ready",
      },
      {
        name: "broken.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 999,
        status: "error",
      },
      {
        name: "notes.md",
        mimeType: "text/markdown",
        textContent: "你好世界",
        status: "ready",
      },
    ]);
    expect(serialized).toEqual([
      {
        name: "schema.sql",
        mime_type: "application/sql",
        size_bytes: 128,
        excerpt: "CREATE TABLE items (id UUID PRIMARY KEY);",
      },
      {
        name: "notes.md",
        mime_type: "text/markdown",
        size_bytes: 12,
        excerpt: "你好世界",
      },
    ]);
  });

  test("postBotThreadMessageClean forwards model override & attachments, and cancelBotThreadRun calls /cancel with 404 fallback", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const origPost = apiClient.post.bind(apiClient);
    let nextMode: "ok" | "cancel_ok" | "cancel_404" = "ok";
    (apiClient as unknown as { post: typeof apiClient.post }).post = (async <T,>(
      path: string,
      body?: unknown,
    ): Promise<T> => {
      calls.push({ path, body });
      if (nextMode === "cancel_404") {
        throw new ApiError(404, "Not Found");
      }
      if (nextMode === "cancel_ok") {
        return { cancelled: true, thread_id: "th-1" } as unknown as T;
      }
      return {
        user_message: { id: "m1" },
        dispatched_bot_replies: [],
        summary_message: null,
        rev: 1,
      } as unknown as T;
    }) as typeof apiClient.post;

    try {
      await postBotThreadMessageClean("space-1", "th-1", {
        content: "检查 schema",
        reasoning_effort: "high",
        model: "gpt-5",
        attachments: [
          {
            name: "schema.sql",
            mime_type: "application/sql",
            size_bytes: 42,
            excerpt: "SELECT 1;",
          },
        ],
      });
      expect(calls[0].path).toBe("/api/v1/spaces/space-1/bots/threads/th-1/messages");
      expect(calls[0].body).toEqual({
        content: "检查 schema",
        reasoning_effort: "high",
        model: "gpt-5",
        attachments: [
          {
            name: "schema.sql",
            mime_type: "application/sql",
            size_bytes: 42,
            excerpt: "SELECT 1;",
          },
        ],
      });

      nextMode = "cancel_ok";
      const okRes = await cancelBotThreadRun("space-1", "th-1");
      expect(calls[1].path).toBe("/api/v1/spaces/space-1/bots/threads/th-1/cancel");
      expect(okRes).toEqual({ cancelled: true, thread_id: "th-1" });

      nextMode = "cancel_404";
      const notFoundRes = await cancelBotThreadRun("space-1", "th-1");
      expect(notFoundRes).toEqual({ cancelled: false });
    } finally {
      (apiClient as unknown as { post: typeof apiClient.post }).post = origPost;
    }
  });
});
