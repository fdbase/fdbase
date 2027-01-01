/**
 * Full-App E2E Real macOS Visual Acceptance Suite (`nsh/test`) covering
 * ZCode + Codync + ROADMAP P0-P2 across 10 real 1280x840 macOS AppKit PNGs:
 * 01. `01-agent-chat-light.png`
 * 02. `02-agent-chat-dark.png`
 * 03. `03-composer-popovers.png`
 * 04. `04-agent-recovery-askuser.png`
 * 05. `05-agent-runtime-worktree.png`
 * 06. `06-bots-workbench-light.png`
 * 07. `07-settings-3scope-providers.png`
 * 08. `08-settings-harness-mcp.png`
 * 09. `09-home-bento-light.png`
 * 10. `10-meetings-approvals.png`
 *
 * - On pure headless `nsh test`, `captureShot` detects `ERR_NSH_TEST_UNSUPPORTED` and
 *   skips PNG writing cleanly so CI stays 100% green while exercising every UI state.
 * - On graphical macOS AppKit (`nsh test --target macos --headless`), writes all 10 PNGs
 *   to `SHOWCASE_SHOT_DIR` (or the default visual acceptance screenshot directory).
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
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
} from "../../lib/types";

const ENV_SHOT_DIR = (process.env.SHOWCASE_SHOT_DIR ?? "").trim().replace(/\/+$/, "");
const FALLBACK_SHOT_DIR =
  "/Users/chendahuang/.gemini/antigravity/brain/30de44d6-4565-4bc1-b2a4-9d5598988f6d/final-screenshots";
let screenshotSupported: boolean | null = null;

async function captureShot(app: App, filename: string): Promise<void> {
  if (screenshotSupported === false) return;
  const dir = ENV_SHOT_DIR || FALLBACK_SHOT_DIR;
  await app.wait(180);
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

const SHOWCASE_MODELS: GatewayModelItem[] = [
  {
    id: "claude-sonnet-4-5",
    display_name: "Claude Sonnet 4.5",
    provider_id: "prov-anthropic",
    provider_name: "Anthropic",
    provider_kind: "anthropic",
    capabilities: { thinking: true, vision: true, tool_use: true },
    context_window: 200_000,
    supported_effort_levels: ["off", "low", "medium", "high"],
    default_effort: "medium",
    is_default: true,
  },
  {
    id: "gpt-5",
    display_name: "GPT-5",
    provider_id: "prov-openai",
    provider_name: "OpenAI",
    provider_kind: "openai_compatible",
    capabilities: { thinking: true, vision: true, tool_use: true },
    context_window: 400_000,
    supported_effort_levels: ["low", "medium", "high"],
    default_effort: "high",
    is_default: false,
  },
  {
    id: "deepseek-reasoner",
    display_name: "DeepSeek Reasoner",
    provider_id: "prov-deepseek",
    provider_name: "DeepSeek",
    provider_kind: "openai_compatible",
    capabilities: { thinking: true, vision: false, tool_use: true },
    context_window: 128_000,
    supported_effort_levels: ["off", "medium", "high"],
    default_effort: "medium",
    is_default: false,
  },
];

const SHOWCASE_PROVIDERS: ProviderSummary[] = [
  {
    id: "prov-anthropic",
    org_id: "org-fdbase",
    name: "Anthropic 主通道",
    kind: "anthropic",
    base_url: "https://api.anthropic.com",
    default_model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4"],
    has_api_key: true,
    is_default: true,
    enabled: true,
    sort_order: 0,
    created_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-04-02T09:00:00.000Z",
  },
  {
    id: "prov-openai",
    org_id: "org-fdbase",
    name: "OpenAI Responses 节点",
    kind: "openai_responses",
    base_url: "https://api.openai.com/v1",
    default_model: "gpt-5",
    models: ["gpt-5", "gpt-4.1-mini"],
    has_api_key: true,
    is_default: false,
    enabled: true,
    sort_order: 1,
    created_at: "2026-03-05T00:00:00.000Z",
    updated_at: "2026-04-02T08:40:00.000Z",
  },
  {
    id: "prov-deepseek",
    org_id: "org-fdbase",
    name: "DeepSeek 推理通道",
    kind: "openai_compatible",
    base_url: "https://api.deepseek.com/v1",
    default_model: "deepseek-reasoner",
    models: ["deepseek-reasoner", "deepseek-chat"],
    has_api_key: true,
    is_default: false,
    enabled: true,
    sort_order: 2,
    created_at: "2026-03-10T00:00:00.000Z",
    updated_at: "2026-04-01T16:10:00.000Z",
  },
];

const SHOWCASE_BOTS: BotSummary[] = [
  {
    id: "bot-arch",
    org_id: "org-fdbase",
    space_id: "default",
    slug: "architect",
    name: "架构评审搭子",
    description: "负责 PG17 单真源建模、Rust 并发审查与发版门禁",
    system_prompt: "你是 FDBase 架构评审搭子，严谨核查数据一致性与安全边界。",
    harness_engine: "claude",
    model: "claude-sonnet-4-5",
    avatar_emoji: null,
    enabled: true,
    created_by: "user-lin",
    created_at: "2026-03-10T08:00:00.000Z",
    updated_at: "2026-04-02T09:15:00.000Z",
  },
  {
    id: "bot-qa",
    org_id: "org-fdbase",
    space_id: "default",
    slug: "release-qa",
    name: "质量验收助理",
    description: "汇总多维表缺陷台账与端到端截图验收清单",
    system_prompt: "你是 FDBase 质量验收助理，负责追踪回归用例与风险项。",
    harness_engine: "codex",
    model: "gpt-5",
    avatar_emoji: null,
    enabled: true,
    created_by: "user-lin",
    created_at: "2026-03-12T08:30:00.000Z",
    updated_at: "2026-04-02T09:20:00.000Z",
  },
];

const SHOWCASE_BOT_THREADS: BotThreadSummary[] = [
  {
    id: "th-ship-review",
    org_id: "org-fdbase",
    space_id: "default",
    title: "Q2 版本发布联合评审室",
    participant_bot_ids: ["bot-arch", "bot-qa"],
    summarizer_bot_id: "bot-arch",
    rev: 4,
    created_by: "user-lin",
    created_at: "2026-04-02T08:00:00.000Z",
    updated_at: "2026-04-02T10:15:00.000Z",
  },
];

const SHOWCASE_BOT_MESSAGES: BotThreadMessage[] = [
  {
    id: "bm-1",
    org_id: "org-fdbase",
    thread_id: "th-ship-review",
    sender_type: "user",
    sender_user_id: "user-lin",
    sender_bot_id: null,
    content: "@architect 请核对本机计算节点与 PG17 MCP 记忆桥接的发版健康度。",
    mentioned_bot_slugs: ["architect"],
    is_summary: false,
    rev: 1,
    created_at: "2026-04-02T10:05:00.000Z",
  },
  {
    id: "bm-2",
    org_id: "org-fdbase",
    thread_id: "th-ship-review",
    sender_type: "bot",
    sender_user_id: null,
    sender_bot_id: "bot-arch",
    content: [
      "```tool_trace",
      '[{"id":"bt-1","name":"memory_recall","status":"completed","duration_ms":22,"summary":"召回 3 条 PG17 发版规范记忆"},{"id":"bt-2","name":"workspace.read_file","status":"completed","duration_ms":45,"summary":"检查 client_routes_openapi.json 路由对齐"}]',
      "```",
      "已完成本机计算节点体检，MCP 记忆桥接与 OpenAPI 路由全部对齐：",
      "",
      "```bash",
      "python3 apps/NSH/scripts/check-client-routes-openapi.py",
      "# validated 36 client routes against docs/openapi.json (0 drift)",
      "```",
      "",
      "建议在右侧抽屉保持 `MemoryHub` 自动召回开启，进入最终端到端验收阶段。",
    ].join("\n"),
    mentioned_bot_slugs: [],
    is_summary: false,
    rev: 2,
    created_at: "2026-04-02T10:06:30.000Z",
  },
];

const SHOWCASE_APPROVALS: ApprovalItem[] = [
  {
    id: "apr-bot-write-1",
    conversation_id: "conv-zcode",
    title: "写入 Q2 发版阻塞项至空间多维表",
    tool_name: "core.tables.batch_create_records",
    payload_preview: '{"table":"Q2 交付台账","rows":3,"priority":"P0"}',
    risk_level: "medium",
    status: "pending",
    created_at: "2026-04-02T10:12:00.000Z",
  },
  {
    id: "apr-mem-2",
    conversation_id: "conv-zcode",
    title: "沉淀架构决议至空间长期记忆",
    tool_name: "core.memory.propose",
    payload_preview: '{"kind":"decision","source":"fdb://page/doc-arch","summary":"严格锁定离线会议禁止跨会议声纹采集"}',
    risk_level: "low",
    status: "pending",
    created_at: "2026-04-02T10:14:00.000Z",
  },
  {
    id: "apr-perm-3",
    conversation_id: "conv-zcode",
    title: "扩展插件申请只读访问代码仓库",
    tool_name: "plugin.permission.fs_read",
    payload_preview: '{"plugin_id":"ext.git-audit","scope":"/Users/team/fdbase-workspace"}',
    risk_level: "high",
    status: "pending",
    created_at: "2026-04-02T10:16:00.000Z",
  },
];

const SHOWCASE_MCP_SERVERS: McpServerSummary[] = [
  {
    id: "mcp-pg17-kb",
    org_id: "org-fdbase",
    space_id: "default",
    name: "PG17 知识库与记忆网关",
    transport: "http",
    endpoint_url: "http://127.0.0.1:8787/api/v1/mcp/memory",
    command: null,
    args: [],
    has_headers_secret: true,
    enabled: true,
    allow_private: true,
    consecutive_failures: 0,
    circuit_open_until: null,
    last_error: null,
    last_healthy_at: "2026-04-02T10:25:00.000Z",
    discovered_tools: [
      { name: "memory_recall", description: "召回空间长期记忆", input_schema: { type: "object", properties: { query: { type: "string" } } } },
      { name: "kb_search_hybrid", description: "联合检索文档与多维表", input_schema: { type: "object", properties: { q: { type: "string" } } } },
    ],
    disabled_tools: [],
    created_at: "2026-03-15T08:00:00.000Z",
    updated_at: "2026-04-02T10:25:00.000Z",
  },
];

function buildFullShowcaseNetwork(): Record<
  string,
  StubResponse | ((req: StubRequest) => StubResponse)
> {
  const nowIso = new Date().toISOString();
  const yesterdayIso = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const earlierIso = "2026-02-18T09:00:00.000Z";

  const homeCanvas = {
    id: "canvas-home-default",
    space_id: "default",
    scope_type: "home",
    title: "核心工作总览",
    revision: 3,
    is_default: true,
    layout: {
      columns: 4,
      widgets: [
        { id: "w-recent-docs", source_id: "builtin.recent_docs", size: "2x2", position: 0 },
        { id: "w-approvals", source_id: "builtin.pending_approvals", size: "2x1", position: 1 },
        { id: "w-tables", source_id: "table.tbl-roadmap", size: "2x1", position: 2 },
        { id: "w-memory", source_id: "core.memory.recent", size: "2x1", position: 3 },
        { id: "w-chats", source_id: "builtin.recent_conversations", size: "2x1", position: 4 },
      ],
    },
    updated_at: nowIso,
  };

  return {
    "GET */api/v1/gateway/models": jsonResp({ models: SHOWCASE_MODELS }),
    "GET */api/v1/providers": jsonResp(SHOWCASE_PROVIDERS),
    "POST */api/v1/providers/*/test": jsonResp({
      ok: true,
      mode: "inference",
      ttft_ms: 214,
      latency_ms: 318,
      status_code: 200,
      message: "推理连通性校验通过",
    }),
    "GET */api/v1/settings": jsonResp({
      default_provider_id: "prov-anthropic",
      default_model: "claude-sonnet-4-5",
      default_reasoning_effort: "medium",
    }),
    "GET */api/v1/conversations?*": jsonResp([
      {
        id: "conv-zcode",
        space_id: "default",
        title: "PG17 Plan 模式只读工具裁剪",
        updated_at: nowIso,
      },
      {
        id: "conv-arch",
        space_id: "default",
        title: "桌面端 Worktree 孤儿清理策略",
        updated_at: nowIso,
        unread: true,
      },
      {
        id: "conv-perf",
        space_id: "default",
        title: "SSE 流式分帧合并延迟排查",
        updated_at: yesterdayIso,
      },
      {
        id: "conv-old",
        space_id: "default",
        title: "Q1 发布复盘与视觉走查清单",
        updated_at: earlierIso,
      },
    ]),
    "GET */api/v1/conversations/conv-zcode/messages": jsonResp([
      {
        id: "msg-init-u1",
        conversation_id: "conv-zcode",
        role: "user",
        content: "请审查 server/crates/fdbase-mod-chat/src/service.rs 的 Plan 模式只读过滤并补充测试。",
        created_at: nowIso,
      },
    ]),
    "GET */api/v1/conversations/*/messages": jsonResp([]),
    "GET */api/v1/conversations/*/compactions": jsonResp({ compactions: [] }),
    "GET */api/v1/spaces/default/bots": jsonResp(SHOWCASE_BOTS),
    "GET */api/v1/spaces/default/bots/threads": jsonResp(SHOWCASE_BOT_THREADS),
    "GET */api/v1/spaces/default/bots/threads/th-ship-review/messages*": jsonResp(SHOWCASE_BOT_MESSAGES),
    "GET */api/v1/spaces/default/bots/threads/*/messages*": jsonResp([]),
    "GET */api/v1/spaces/default/bots/team-tasks*": jsonResp([]),
    "GET */api/v1/spaces/default/bots/triggers*": jsonResp([]),
    "GET */api/v1/spaces/default/bots/triggers/*/runs*": jsonResp([]),
    "GET */api/v1/spaces/default/bots/bot-arch/bindings*": jsonResp([
      {
        id: "bind-mem",
        org_id: "org-fdbase",
        bot_id: "bot-arch",
        plugin_id: "core.memory",
        plugin_driver: "builtin",
        allowed_capabilities: ["read", "write"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-03-10T08:00:00.000Z",
        updated_at: "2026-04-02T09:00:00.000Z",
      },
      {
        id: "bind-mcp",
        org_id: "org-fdbase",
        bot_id: "bot-arch",
        plugin_id: "mcp:mcp-pg17-kb",
        plugin_driver: "mcp",
        allowed_capabilities: ["invoke"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-03-10T08:00:00.000Z",
        updated_at: "2026-04-02T09:00:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/bots/*/bindings*": jsonResp([]),
    "GET */api/v1/spaces/default/bots/bot-arch/harness": jsonResp({
      bot_id: "bot-arch",
      bot_slug: "architect",
      harness_engine: "claude",
      local_harness_binding: {
        harness: "claude",
        compute_node_id: "mac-studio-local",
        workspace_dir: "/Users/team/fdbase-workspace",
        fallback_to_cloud: true,
      },
      node_online: true,
      routing_mode: "local_ready",
      status_message: "Mac Studio 本机计算节点在线，优先使用本机 Claude Code 执行",
    }),
    "GET */api/v1/spaces/default/bots/*/harness": jsonResp({
      bot_id: "bot-qa",
      bot_slug: "release-qa",
      harness_engine: "codex",
      local_harness_binding: null,
      node_online: false,
      routing_mode: "cloud_fallback",
      status_message: "使用云端网关模型执行",
    }),
    "GET */api/v1/mcp/servers*": jsonResp(SHOWCASE_MCP_SERVERS),
    "GET */api/v1/skills*": jsonResp({ skills: [] }),
    "GET */api/v1/approvals*": jsonResp({ approvals: SHOWCASE_APPROVALS }),
    "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
      nodes: [
        {
          id: "wn-arch",
          space_id: "default",
          parent_id: null,
          position: 1000,
          node_kind: "page",
          target_uri: "fdb://page/doc-arch",
          title_cache: "PG17 单真源与统一知识树规格",
          updated_at: nowIso,
        },
      ],
    }),
    "GET */api/v1/kb/folders*": jsonResp([]),
    "GET */api/v1/kb/documents*": jsonResp([
      {
        id: "doc-arch",
        space_id: "default",
        title: "PG17 单真源与统一知识树规格",
        kind: "markdown",
        excerpt: "所有文档、多维表与长期记忆共用 PG17 节点索引与权限边界。",
        updated_at: nowIso,
      },
      {
        id: "doc-release",
        space_id: "default",
        title: "Q2 桌面端发布验收清单",
        kind: "markdown",
        excerpt: "覆盖 Agent 工作台、AI 同事群聊、3 层设置与离线会议纪要闭环。",
        updated_at: yesterdayIso,
      },
    ]),
    "GET */api/v1/tables*": jsonResp([
      {
        id: "tbl-roadmap",
        space_id: "default",
        name: "Q2 核心交付台账",
        description: "追踪多端发版里程碑与阻塞项",
        fields: [
          { key: "title", name: "事项", type: "text" },
          { key: "owner", name: "负责人", type: "text" },
          { key: "status", name: "状态", type: "select" },
        ],
        record_count: 14,
        updated_at: nowIso,
      },
    ]),
    "GET */api/v1/canvases/sources*": jsonResp({
      builtins: [
        { source_id: "builtin.recent_docs", title: "最近文档", default_size: "2x2" },
        { source_id: "builtin.pending_approvals", title: "待审批门禁", default_size: "2x1" },
        { source_id: "builtin.recent_conversations", title: "近期对话", default_size: "2x1" },
      ],
      plugins: [
        {
          source_id: "core.memory.recent",
          plugin_id: "core.memory",
          widget_type: "recent",
          title: "长期记忆动态",
          default_size: "2x1",
          enabled: true,
        },
      ],
      tables: [
        {
          source_id: "table.tbl-roadmap",
          table_id: "tbl-roadmap",
          title: "Q2 核心交付台账",
          default_size: "2x1",
        },
      ],
    }),
    "GET */api/v1/canvases?*": jsonResp({ canvases: [homeCanvas] }),
    "POST */api/v1/canvases/*/resolve": jsonResp({
      canvas_id: "canvas-home-default",
      revision: 3,
      widgets: [
        {
          widget_id: "w-recent-docs",
          status: "ok",
          title: "最近知识文档",
          spec: {
            primitive: "list",
            items: [
              { title: "PG17 单真源与统一知识树规格", subtitle: "刚刚更新 · 架构规范", uri: "fdb://page/doc-arch" },
              { title: "Q2 桌面端发布验收清单", subtitle: "昨天更新 · 发版门禁", uri: "fdb://page/doc-release" },
              { title: "Tone UI 视觉走查基准", subtitle: "3 天前 · 设计系统", uri: "fdb://page/doc-tone" },
            ],
          },
        },
        {
          widget_id: "w-approvals",
          status: "ok",
          title: "待审批 HITL 队列",
          spec: {
            primitive: "stat",
            value: "3",
            label: "待确认门禁",
            hint: "含 1 项高危本机委托待确认",
            uri: "fdb://space/approvals",
          },
        },
        {
          widget_id: "w-tables",
          status: "ok",
          title: "Q2 核心交付台账",
          spec: {
            primitive: "stat",
            value: "14 / 16",
            label: "已验绿里程碑",
            hint: "87.5% 已完成",
            uri: "fdb://table/tbl-roadmap",
          },
        },
        {
          widget_id: "w-memory",
          status: "ok",
          title: "MemoryHub 活跃记忆",
          spec: {
            primitive: "list",
            items: [
              { title: "离线会议严格禁用跨会议声纹采集", subtitle: "合规决议 · 置信度 0.98" },
              { title: "桌面端单盒发送器统一承接插队与排队", subtitle: "架构约定 · ZC-06" },
            ],
          },
        },
        {
          widget_id: "w-chats",
          status: "ok",
          title: "近期智能体对话",
          spec: {
            primitive: "list",
            items: [
              { title: "PG17 Plan 模式只读工具裁剪", subtitle: "已置顶 · ZeroClaw" },
              { title: "桌面端 Worktree 孤儿清理策略", subtitle: "未读更新 · Claude Code" },
            ],
          },
        },
      ],
    }),
    "GET */api/v1/search*": jsonResp({ items: [] }),
    "GET */api/v1/chat/search*": jsonResp({ hits: [], total: 0 }),
  };
}

describe("Full-App E2E Real macOS Visual Acceptance Suite (10 PNGs)", () => {
  test("captures all 10 authentic 1280x840 scenes across Agent, Bots, Settings, Home, Approvals & Meetings", async () => {
    const app = await open("./FullAppShowcaseHarness.tsx", {
      width: 1280,
      height: 840,
      locale: "zh-Hans-CN",
      network: buildFullShowcaseNetwork(),
    });

    await app.waitFor("id:fullapp-showcase-root");
    await app.waitFor("id:agent-workbench-view");
    await app.waitFor("id:agent-thread-row-conv-zcode");

    // 1. Agent Workbench (Light): trigger local run with checkpoint + rich ReasoningBlock / ToolGroupBlock / CodeBlock / HitlApprovalCard + DiffInspectorPane
    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:agent-engine-picker");
    await app.press("id:engine-opt-zeroclaw");
    await app.type("id:agent-composer-input", "核对 Plan 模式只读工具裁剪并运行单测");
    await app.press("id:agent-send-btn");
    await app.wait(120);
    await app.press("id:showcase-emit-agent-turn");
    await app.waitUntil(() => app.texts().join(" ").includes("resolve_plan_mode_tools"));
    await app.waitUntil(() => app.texts().join(" ").includes("允许执行全量工作区集成测试"));
    await captureShot(app, "01-agent-chat-light.png");

    // 2. Agent Workbench (Dark Mode WCAG AA check)
    await app.press("id:showcase-theme-toggle");
    await captureShot(app, "02-agent-chat-dark.png");
    await app.press("id:showcase-theme-toggle");

    // 3. Composer with ModelSelectorPopover open cleanly (0px layout jump)
    await app.press("id:showcase-toggle-inspector");
    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:agent-engine-picker");
    await captureShot(app, "03-composer-popovers.png");
    await app.keyboard.press("escape");

    // 4. StreamRecoveryBanner (429 / partial preserved) + AskUserQuestionCard + ConversationFindBar
    await app.press("id:hitl-once-req-hitl-cargo");
    await app.wait(100);
    await app.press("id:showcase-emit-recovery");
    await app.waitFor("id:stream-error-recovery-banner");
    await app.waitFor("id:ask-question-card-ask-pg17-migration");
    await app.keyboard.press("mod+f");
    await app.waitFor("id:agent-find-bar");
    await app.type("id:agent-find-input", "PG17");
    await captureShot(app, "04-agent-recovery-askuser.png");
    await app.keyboard.press("escape");

    // 5. Right ContextDock: EffectiveRuntimePane + WorktreeAndLimitsPane (disk stats + orphan cleanup)
    await app.press("id:showcase-nav-runtime_worktree");
    await app.waitFor("id:showcase-runtime-worktree-scene");
    await app.waitFor("id:agent-effective-runtime-pane");
    await app.waitUntil(() => app.texts().join(" ").includes("FDBASE_SPACE_ID"));
    await captureShot(app, "05-agent-runtime-worktree.png");

    // 6. Bots Workbench (Light): group chat + code block toolbar + ToolGroupBlock + local harness badge + Bot Drawer
    await app.press("id:showcase-nav-bots");
    await app.waitFor("id:bots-canvas");
    await app.waitUntil(() => app.texts().join(" ").includes("Q2 版本发布联合评审室"));
    await app.press("id:bots-open-settings-btn");
    await app.waitFor("id:bots-settings-close-btn");
    await captureShot(app, "06-bots-workbench-light.png");
    await app.press("id:bots-settings-close-btn");
    await app.wait(100);

    // 7. SettingsView dedicated 4-group sidebar + unified Models pane
    await app.press("id:showcase-nav-settings_providers");
    await app.waitFor("id:settings-view");
    await app.waitFor("id:settings-back-btn");
    await app.waitFor("id:models-settings-pane");
    await app.waitUntil(() => app.texts().join(" ").includes("Anthropic 主通道"));
    await captureShot(app, "07-settings-3scope-providers.png");

    // 8. HarnessSettingsPane + McpInspectorSection + UpdaterSection + BackupAndSyncSection
    await app.press("id:showcase-nav-settings_harness_mcp");
    await app.waitFor("id:showcase-harness-mcp-scene");
    await app.waitUntil(() => {
      const txt = app.texts().join(" ");
      return txt.includes("memory_recall") && txt.includes("一键生成加密备份");
    });
    await captureShot(app, "08-settings-harness-mcp.png");

    // 9. Bento Home canvas with populated widgets
    await app.press("id:showcase-nav-home");
    await app.waitFor("id:home-view");
    await app.waitUntil(() => app.texts().join(" ").includes("最近知识文档"));
    await captureShot(app, "09-home-bento-light.png");

    // 10. Global Approvals & Offline Meetings view (pending HITL queue + transcript & generated minutes)
    await app.press("id:showcase-nav-meetings_approvals");
    await app.waitFor("id:showcase-meetings-approvals-scene");
    await app.waitFor("id:approvals-view");
    await app.waitFor("id:meetings-view");
    await app.press("id:showcase-emit-meeting");
    await app.press("id:meetings-transcript-toggle");
    await app.waitUntil(() => app.texts().join(" ").includes("PG17 单真源已经通过 153 项服务端单测"));
    await app.press("id:meetings-generate-minutes-btn");
    await app.waitFor("id:meetings-minutes-content");
    await captureShot(app, "10-meetings-approvals.png");
  });
});
