/**
 * Headless unit & UI integration tests for native NSH `BotsView`
 * (AI Colleagues & Collaborative Rooms Workbench).
 * Covers roster separation, bot/room switching, `@mention` insertion,
 * 30s hire wizard with bindings, confirm-danger deletion, full profile & 3-tier RBAC,
 * autonomous duty triggers, streaming isolation, and deep-linking.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import type {
  BotPluginBinding,
  BotSummary,
  BotThreadSummary,
  BotTriggerDto,
  McpServerSummary,
  ProviderSummary,
} from "../lib/types";
import { ApiError } from "../lib/api";
import { parseBotSystemEvent } from "../lib/store";
import {
  buildMcpServerDraftRows,
  classifyBotsError,
  createLiveMessageTracker,
  createThreadScrollCache,
  estimateBotThreadTokens,
  evaluateBotTriggerPreflight,
  extractMemoryHubBinding,
  mergeAllBotBindingInputs,
  resolveBotsRosterResize,
} from "./bots/botsHelpers";
import {
  BOT_CAPABILITY_MATRIX,
  BOT_ROLE_PRESETS,
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  buildCapabilityDraft,
  clearCompletedStreamsForThread,
  DEFAULT_HARNESS_ENGINE,
  extractAtMentionQuery,
  filterBotsForMention,
  findDirectThreadForBot,
  formatHarnessEngineLabel,
  formatLocalHarnessBadge,
  formatLocalHarnessLabel,
  formatTriggerDateTime,
  HARNESS_ENGINES,
  hasActiveDutyTrigger,
  insertAtMention,
  LOCAL_HARNESS_KINDS,
  localHarnessEngineIconId,
  normalizeHarnessEngine,
  normalizeLocalHarnessBinding,
  reduceBotAttentionDots,
  reduceBotReplyDelta,
  reduceBotThinkingDelta,
  reduceBotToolStep,
  serializeLocalHarnessBinding,
  summarizeTriggerSopGraph,
  taskStatusLabel,
  toBindingInputs,
  triggerSourceLabel,
  validateCronExpr,
} from "./bots/botsData";
import {
  countDiffPatchStats,
  extractApprovalIdsFromContent,
  formatQuotedMessage,
  linkifyFileLineRefs,
  parseDiffPatchBlock,
  parseFileLineLink,
  parseMessageSegments,
  parseToolTraceBlock,
  splitToolTraceSections,
} from "./bots/MessageRichBlocks";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const SAMPLE_BOTS: BotSummary[] = [
  {
    id: "bot-dev",
    org_id: "org-1",
    space_id: "default",
    slug: "dev-buddy",
    name: "研发搭子",
    description: "代码审查与工程排错",
    system_prompt: "你是研发搭子",
    harness_engine: "claude",
    model: "claude-sonnet-4",
    avatar_emoji: null,
    enabled: true,
    created_by: "user-1",
    created_at: "2026-04-02T08:00:00.000Z",
    updated_at: "2026-04-02T09:00:00.000Z",
  },
  {
    id: "bot-data",
    org_id: "org-1",
    space_id: "default",
    slug: "table-assistant",
    name: "数据台账助理",
    description: "台账汇总与字段核对",
    system_prompt: "你是数据台账助理",
    harness_engine: "codex",
    model: null,
    avatar_emoji: null,
    enabled: true,
    created_by: "user-1",
    created_at: "2026-04-02T08:10:00.000Z",
    updated_at: "2026-04-02T09:10:00.000Z",
  },
];

const SAMPLE_THREADS: BotThreadSummary[] = [
  {
    id: "th-release",
    org_id: "org-1",
    space_id: "default",
    title: "版本发布评审群",
    participant_bot_ids: ["bot-dev", "bot-data"],
    summarizer_bot_id: "bot-dev",
    rev: 2,
    created_by: "user-1",
    created_at: "2026-04-02T09:00:00.000Z",
    updated_at: "2026-04-02T10:00:00.000Z",
  },
  {
    id: "th-direct-data",
    org_id: "org-1",
    space_id: "default",
    title: "与 数据台账助理 直聊",
    participant_bot_ids: ["bot-data"],
    summarizer_bot_id: null,
    rev: 1,
    created_by: "user-1",
    created_at: "2026-04-02T08:30:00.000Z",
    updated_at: "2026-04-02T09:30:00.000Z",
  },
];

function buildBotsNetwork(overrides?: Record<string, StubResponse>): Record<string, StubResponse> {
  return {
    "GET */api/v1/providers": jsonResp([
      {
        id: "prov-anthropic",
        org_id: "org-1",
        name: "Anthropic",
        kind: "anthropic",
        base_url: "https://api.anthropic.com",
        default_model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
        has_api_key: true,
        is_default: true,
        enabled: true,
        created_at: "2026-04-02T00:00:00Z",
        updated_at: "2026-04-02T00:00:00Z",
      },
    ]),
    "GET */api/v1/mcp/servers*": jsonResp([
      {
        id: "mcp-1",
        org_id: "org-1",
        space_id: "default",
        name: "PG17 Repo Tools",
        transport: "http",
        endpoint_url: "http://127.0.0.1:9001/mcp",
        args: [],
        has_headers_secret: false,
        enabled: true,
        allow_private: true,
        consecutive_failures: 0,
        circuit_open_until: null,
        last_error: null,
        last_healthy_at: "2026-04-02T09:00:00Z",
        discovered_tools: [
          { name: "search_code", description: "Search code", input_schema: {}, read_only: true },
          { name: "run_sql", description: "Run SQL", input_schema: {}, read_only: false },
        ],
        disabled_tools: ["run_sql"],
        tool_stats: {},
        created_at: "2026-04-02T00:00:00Z",
        updated_at: "2026-04-02T00:00:00Z",
      },
    ]),
    "POST */api/v1/kb/documents": jsonResp(
      {
        id: "doc-snippet-1",
        space_id: "default",
        folder_id: null,
        title: "bash 代码片段",
        content_md: "```bash\necho ok\n```",
        created_at: "2026-04-02T10:30:00Z",
        updated_at: "2026-04-02T10:30:00Z",
      },
      201,
    ),
    "GET */api/v1/gateway/models": jsonResp({
      models: [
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
          provider_kind: "openai",
          capabilities: { thinking: true, vision: true, tool_use: true },
          context_window: 400_000,
          supported_effort_levels: ["low", "high"],
          default_effort: "high",
          is_default: false,
        },
      ],
    }),
    "GET */api/v1/skills*": jsonResp({
      skills: [
        {
          id: "skill-release-check",
          slug: "release-checklist",
          name: "发布前门禁核查",
          description: "自动检查 OpenAPI 契约与单元测试覆盖率。",
          version: "1.2.0",
          enabled: true,
          source: "workspace",
        },
      ],
    }),
    "GET */api/v1/spaces/default/bots": jsonResp(SAMPLE_BOTS),
    "POST */api/v1/spaces/default/bots": jsonResp(
      {
        id: "bot-researcher",
        org_id: "org-1",
        space_id: "default",
        slug: "kb-researcher",
        name: "知识研究员",
        description: "梳理知识库文档、沉淀纪要与专题调研",
        system_prompt: "你是知识研究员",
        harness_engine: "zeroclaw",
        model: null,
        avatar_emoji: "book-open",
        enabled: true,
        created_by: "user-1",
        created_at: "2026-04-02T10:30:00.000Z",
        updated_at: "2026-04-02T10:30:00.000Z",
      },
      201,
    ),
    "PATCH */api/v1/spaces/default/bots/bot-dev": jsonResp({
      ...SAMPLE_BOTS[0],
      name: "研发搭子",
      description: "专注发布门禁与代码评审",
      harness_engine: "codex",
      updated_at: "2026-04-02T10:40:00.000Z",
    }),
    "PATCH */api/v1/spaces/default/bots/bot-data": jsonResp({
      ...SAMPLE_BOTS[1],
      model: "gpt-5",
      updated_at: "2026-04-02T10:41:00.000Z",
    }),
    "DELETE */api/v1/spaces/default/bots/bot-data": {
      status: 204,
      headers: {},
      body: "",
    },
    "GET */api/v1/spaces/default/bots/bot-dev/bindings": jsonResp([
      {
        id: "bind-1",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "core.workspace",
        plugin_driver: "builtin",
        allowed_capabilities: ["read", "write"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-04-02T08:00:00.000Z",
        updated_at: "2026-04-02T08:00:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/bots/bot-data/bindings": jsonResp([]),
    "PUT */api/v1/spaces/default/bots/bot-dev/bindings": jsonResp([
      {
        id: "bind-1",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "core.workspace",
        plugin_driver: "builtin",
        allowed_capabilities: ["read", "write"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-04-02T08:00:00.000Z",
        updated_at: "2026-04-02T10:40:00.000Z",
      },
      {
        id: "bind-2",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "mcp",
        plugin_driver: "mcp",
        allowed_capabilities: ["invoke"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-04-02T10:40:00.000Z",
        updated_at: "2026-04-02T10:40:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/bots/bot-dev/harness": jsonResp({
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      harness_engine: "claude",
      local_harness_binding: {
        harness: "zeroclaw",
        compute_node_id: "desktop-mac-studio",
        workspace_dir: "services/api",
        fallback_to_cloud: true,
        worktree_mode: "side_by_side",
        max_concurrent_tasks: 3,
      },
      node_online: true,
      routing_mode: "local_ready",
      status_message: "节点 desktop-mac-studio 在线，将优先通过本机 ZeroClaw 执行代码任务",
      available_nodes: [
        {
          slug: "desktop-mac-studio",
          name: "Mac Studio",
          online: true,
          capabilities: ["exec", "git"],
          allowed_roots: ["/Users/dev/fdbase", "services/api"],
          installed_harnesses: ["zeroclaw", "claude"],
          last_seen_at: "2026-04-02T10:00:00Z",
        },
        {
          slug: "linux-build-box",
          name: "Linux Build Box",
          online: false,
          capabilities: ["exec"],
          allowed_roots: ["/srv/builds"],
          installed_harnesses: ["zeroclaw"],
          last_seen_at: "2026-04-01T18:00:00Z",
        },
      ],
    }),
    "PUT */api/v1/spaces/default/bots/bot-dev/harness": jsonResp({
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      harness_engine: "codex",
      local_harness_binding: {
        harness: "claude",
        compute_node_id: "desktop-mac-studio",
        workspace_dir: "/Users/dev/fdbase",
        fallback_to_cloud: true,
        worktree_mode: "always",
        max_concurrent_tasks: 4,
      },
      node_online: true,
      routing_mode: "local_ready",
      status_message: "节点 desktop-mac-studio 在线，已切换至本机 Claude 执行",
      available_nodes: [
        {
          slug: "desktop-mac-studio",
          name: "Mac Studio",
          online: true,
          capabilities: ["exec", "git"],
          allowed_roots: ["/Users/dev/fdbase", "services/api"],
          installed_harnesses: ["zeroclaw", "claude"],
          last_seen_at: "2026-04-02T10:00:00Z",
        },
      ],
    }),
    "GET */api/v1/spaces/default/bots/bot-data/harness": jsonResp({
      bot_id: "bot-data",
      bot_slug: "table-assistant",
      harness_engine: "codex",
      local_harness_binding: null,
      node_online: false,
      routing_mode: "cloud_only",
      status_message: "当前使用云端默认执行",
    }),
    "PUT */api/v1/spaces/default/bots/bot-researcher/bindings": jsonResp([
      {
        id: "bind-res-1",
        org_id: "org-1",
        bot_id: "bot-researcher",
        plugin_id: "core.workspace",
        plugin_driver: "builtin",
        allowed_capabilities: ["read", "write"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "2026-04-02T10:30:00.000Z",
        updated_at: "2026-04-02T10:30:00.000Z",
      },
    ]),
    "POST */api/v1/spaces/default/bots/bot-dev/bindings/evaluate": jsonResp({
      allowed: true,
      hitl_required: true,
      reason: "策略要求写入前人工审批",
    }),
    "GET */api/v1/spaces/default/bots/threads": jsonResp(SAMPLE_THREADS),
    "POST */api/v1/spaces/default/bots/threads": jsonResp(
      {
        id: "th-direct-researcher",
        org_id: "org-1",
        space_id: "default",
        title: "与 知识研究员 直聊",
        participant_bot_ids: ["bot-researcher"],
        summarizer_bot_id: null,
        rev: 0,
        created_by: "user-1",
        created_at: "2026-04-02T10:30:00.000Z",
        updated_at: "2026-04-02T10:30:00.000Z",
      },
      201,
    ),
    "DELETE */api/v1/spaces/default/bots/threads/th-release": {
      status: 204,
      headers: {},
      body: "",
    },
    "GET */api/v1/approvals?space_id=default": jsonResp([
      {
        id: "apr-bot-1",
        conversation_id: "th-release",
        title: "写入版本发布台账",
        action_kind: "core.tables.write",
        summary: "将向 release_checklist 表写入 1 条发布核验记录",
        risk_level: "medium",
        status: "pending",
        created_at: "2026-04-02T09:51:00.000Z",
      },
    ]),
    "POST */api/v1/approvals/apr-bot-1/decide": jsonResp({
      id: "apr-bot-1",
      conversation_id: "th-release",
      title: "写入版本发布台账",
      tool_name: "core.tables.write",
      payload_preview: "将向 release_checklist 表写入 1 条发布核验记录",
      risk_level: "medium",
      status: "approved",
      created_at: "2026-04-02T09:51:00.000Z",
    }),
    "GET */api/v1/spaces/default/bots/threads/th-release/messages*": jsonResp([
      {
        id: "msg-1",
        org_id: "org-1",
        thread_id: "th-release",
        sender_type: "user",
        sender_user_id: "user-1",
        sender_bot_id: null,
        content: "@dev-buddy 请检查本次发布的 OpenAPI 路由校验。",
        mentioned_bot_slugs: ["dev-buddy"],
        is_summary: false,
        rev: 1,
        created_at: "2026-04-02T09:50:00.000Z",
      },
      {
        id: "msg-2",
        org_id: "org-1",
        thread_id: "th-release",
        sender_type: "bot",
        sender_user_id: null,
        sender_bot_id: "bot-dev",
        content:
          "```tool_trace\n[{\"tool_name\":\"core.workspace.search\",\"summary\":\"检索空间知识库\",\"status\":\"completed\"},{\"tool_name\":\"core.tables.write\",\"summary\":\"写入数据表待人工审批\",\"status\":\"pending_approval\",\"approval_id\":\"apr-bot-1\"}]\n```\n已核对完毕，所有 core.bots 路由均在契约内。\n```bash\npython3 apps/NSH/scripts/check-client-routes-openapi.py\n```",
        mentioned_bot_slugs: [],
        is_summary: false,
        rev: 2,
        created_at: "2026-04-02T09:51:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/bots/threads/th-direct-data/messages*": jsonResp([
      {
        id: "msg-data-1",
        org_id: "org-1",
        thread_id: "th-direct-data",
        sender_type: "bot",
        sender_user_id: null,
        sender_bot_id: "bot-data",
        content:
          "<think>正在逐列校验台账 12 个关键字段与空值约束</think>\n台账字段巡检已完成，无异常记录。",
        mentioned_bot_slugs: [],
        is_summary: false,
        rev: 1,
        created_at: "2026-04-02T09:30:00.000Z",
      },
    ]),
    "GET */api/v1/spaces/default/bots/threads/th-direct-researcher/messages*": jsonResp([]),
    "POST */api/v1/spaces/default/bots/threads/th-release/cancel": jsonResp({
      cancelled: true,
      thread_id: "th-release",
    }),
    "POST */api/v1/spaces/default/bots/threads/th-release/messages": jsonResp({
      user_message: {
        id: "msg-3",
        org_id: "org-1",
        thread_id: "th-release",
        sender_type: "user",
        sender_user_id: "user-1",
        sender_bot_id: null,
        content: "@dev-buddy 同步进度",
        mentioned_bot_slugs: ["dev-buddy"],
        is_summary: false,
        rev: 3,
        created_at: "2026-04-02T10:10:00.000Z",
      },
      dispatched_bot_replies: [
        {
          id: "msg-4",
          org_id: "org-1",
          thread_id: "th-release",
          sender_type: "bot",
          sender_user_id: null,
          sender_bot_id: "bot-dev",
          content: "收到，正在汇总当前门禁状态。",
          mentioned_bot_slugs: [],
          is_summary: false,
          rev: 4,
          created_at: "2026-04-02T10:11:00.000Z",
        },
      ],
      summary_message: null,
      rev: 4,
    }),
    "GET */api/v1/spaces/default/bots/team-tasks*": jsonResp([
      {
        id: "task-1",
        org_id: "org-1",
        space_id: "default",
        thread_id: "th-release",
        from_bot_id: "bot-dev",
        to_bot_id: "bot-data",
        title: "核对 Q2 指标台账差异",
        payload: {},
        status: "running",
        result_text: "正在比对 12 条台账记录",
        created_by: "user-1",
        created_at: "2026-04-02T09:40:00.000Z",
        updated_at: "2026-04-02T09:55:00.000Z",
      },
    ]),
    "POST */api/v1/spaces/default/bots/team-tasks": jsonResp(
      {
        id: "task-2",
        org_id: "org-1",
        space_id: "default",
        thread_id: "th-release",
        from_bot_id: null,
        to_bot_id: "bot-dev",
        title: "补齐发布说明检查单",
        payload: {},
        status: "pending",
        result_text: null,
        created_by: "user-1",
        created_at: "2026-04-02T10:20:00.000Z",
        updated_at: "2026-04-02T10:20:00.000Z",
      },
      201,
    ),
    "PATCH */api/v1/spaces/default/bots/team-tasks/task-1": jsonResp({
      id: "task-1",
      org_id: "org-1",
      space_id: "default",
      thread_id: "th-release",
      from_bot_id: "bot-dev",
      to_bot_id: "bot-data",
      title: "核对 Q2 指标台账差异",
      payload: {},
      status: "completed",
      result_text: "正在比对 12 条台账记录",
      created_by: "user-1",
      created_at: "2026-04-02T09:40:00.000Z",
      updated_at: "2026-04-02T10:25:00.000Z",
    }),
    "GET */api/v1/spaces/default/bots/triggers": jsonResp([
      {
        id: "trig-existing",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-data",
        thread_id: "th-direct-data",
        name: "每小时台账巡检",
        kind: "cron",
        cron_expr: "0 * * * *",
        event_type: null,
        prompt_template: "巡检台账异常",
        sop_graph_json: {
          nodes: [
            { id: "n1", step: 1, title: "拉取台账数据" },
            { id: "n2", step: 2, title: "核对字段异常" },
            { id: "n3", step: 3, title: "生成巡检摘要" },
          ],
          wires: [
            { from_step: 1, to_step: 2 },
            { from_step: 2, to_step: 3 },
          ],
        },
        enabled: true,
        require_hitl: false,
        last_run_at: "2026-04-02T09:00:00.000Z",
        next_run_at: "2026-04-02T11:00:00.000Z",
        last_status: "succeeded",
        created_by: "user-1",
        created_at: "2026-04-02T08:00:00.000Z",
        updated_at: "2026-04-02T09:00:00.000Z",
      },
    ]),
    "PATCH */api/v1/spaces/default/bots/triggers/trig-existing": jsonResp({
      id: "trig-existing",
      org_id: "org-1",
      space_id: "default",
      bot_id: "bot-data",
      thread_id: "th-direct-data",
      name: "每小时台账巡检（已调优）",
      kind: "cron",
      cron_expr: "0 * * * *",
      event_type: null,
      prompt_template: "巡检台账异常",
      sop_graph_json: {
        nodes: [
          { step: 1, title: "拉取台账数据" },
          { step: 2, title: "核对字段异常" },
          { step: 3, title: "生成巡检摘要" },
        ],
      },
      enabled: true,
      require_hitl: false,
      last_run_at: "2026-04-02T09:00:00.000Z",
      next_run_at: "2026-04-02T11:00:00.000Z",
      last_status: "succeeded",
      created_by: "user-1",
      created_at: "2026-04-02T08:00:00.000Z",
      updated_at: "2026-04-02T10:28:00.000Z",
    }),
    "POST */api/v1/spaces/default/bots/triggers/trig-existing/run": jsonResp({
      trigger: {
        id: "trig-existing",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-data",
        thread_id: "th-direct-data",
        name: "每小时台账巡检",
        kind: "cron",
        cron_expr: "0 * * * *",
        event_type: null,
        prompt_template: "巡检台账异常",
        enabled: true,
        require_hitl: false,
        last_run_at: "2026-04-02T10:36:00.000Z",
        next_run_at: "2026-04-02T11:00:00.000Z",
        last_status: "succeeded",
        created_by: "user-1",
        created_at: "2026-04-02T08:00:00.000Z",
        updated_at: "2026-04-02T10:36:00.000Z",
      },
      run: {
        id: "run-existing-1",
        org_id: "org-1",
        space_id: "default",
        trigger_id: "trig-existing",
        bot_id: "bot-data",
        thread_id: "th-direct-data",
        status: "succeeded",
        trigger_source: "manual",
        summary: "沙箱试跑完成，已产出巡检报告",
        error_message: null,
        output_message_id: "msg-data-1",
        started_at: "2026-04-02T10:36:00.000Z",
        finished_at: "2026-04-02T10:36:02.000Z",
      },
      posted_messages: [],
    }),
    "GET */api/v1/spaces/default/bots/triggers/trig-existing/runs*": jsonResp([
      {
        id: "run-existing-1",
        org_id: "org-1",
        space_id: "default",
        trigger_id: "trig-existing",
        bot_id: "bot-data",
        thread_id: "th-direct-data",
        status: "succeeded",
        trigger_source: "manual",
        summary: "沙箱试跑完成，已产出巡检报告",
        error_message: null,
        output_message_id: "msg-data-1",
        started_at: "2026-04-02T10:36:00.000Z",
        finished_at: "2026-04-02T10:36:02.000Z",
      },
    ]),
    "POST */api/v1/spaces/default/bots/bot-dev/triggers": jsonResp(
      {
        id: "trig-daily",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-dev",
        thread_id: "th-release",
        name: "每日早报",
        kind: "cron",
        cron_expr: "0 9 * * *",
        event_type: null,
        prompt_template: "汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。",
        enabled: true,
        require_hitl: false,
        last_run_at: null,
        next_run_at: "2026-04-03T09:00:00.000Z",
        last_status: "idle",
        created_by: "user-1",
        created_at: "2026-04-02T10:30:00.000Z",
        updated_at: "2026-04-02T10:30:00.000Z",
      },
      201,
    ),
    "PATCH */api/v1/spaces/default/bots/triggers/trig-daily": jsonResp({
      id: "trig-daily",
      org_id: "org-1",
      space_id: "default",
      bot_id: "bot-dev",
      thread_id: "th-release",
      name: "每日早报",
      kind: "cron",
      cron_expr: "0 9 * * *",
      event_type: null,
      prompt_template: "汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。",
      enabled: false,
      require_hitl: false,
      last_run_at: null,
      next_run_at: null,
      last_status: "idle",
      created_by: "user-1",
      created_at: "2026-04-02T10:30:00.000Z",
      updated_at: "2026-04-02T10:31:00.000Z",
    }),
    "DELETE */api/v1/spaces/default/bots/triggers/trig-daily": {
      status: 204,
      headers: {},
      body: "",
    },
    "POST */api/v1/spaces/default/bots/triggers/trig-daily/run": jsonResp({
      trigger: {
        id: "trig-daily",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-dev",
        thread_id: "th-release",
        name: "每日早报",
        kind: "cron",
        cron_expr: "0 9 * * *",
        event_type: null,
        prompt_template: "汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。",
        enabled: false,
        require_hitl: false,
        last_run_at: "2026-04-02T10:35:00.000Z",
        next_run_at: null,
        last_status: "succeeded",
        created_by: "user-1",
        created_at: "2026-04-02T10:30:00.000Z",
        updated_at: "2026-04-02T10:35:00.000Z",
      },
      run: {
        id: "run-1",
        org_id: "org-1",
        space_id: "default",
        trigger_id: "trig-daily",
        bot_id: "bot-dev",
        thread_id: "th-release",
        status: "succeeded",
        trigger_source: "manual",
        summary: "已生成今日空间早报并同步到发布群",
        error_message: null,
        output_message_id: "msg-trig-1",
        started_at: "2026-04-02T10:35:00.000Z",
        finished_at: "2026-04-02T10:35:02.000Z",
      },
      posted_messages: [
        {
          id: "msg-trig-1",
          org_id: "org-1",
          thread_id: "th-release",
          sender_type: "bot",
          sender_user_id: null,
          sender_bot_id: "bot-dev",
          content: "【每日早报】过去 24 小时新增 3 篇文档，所有门禁绿色通过。",
          mentioned_bot_slugs: [],
          is_summary: false,
          rev: 5,
          created_at: "2026-04-02T10:35:02.000Z",
        },
      ],
    }),
    "GET */api/v1/spaces/default/bots/triggers/trig-daily/runs*": jsonResp([
      {
        id: "run-1",
        org_id: "org-1",
        space_id: "default",
        trigger_id: "trig-daily",
        bot_id: "bot-dev",
        thread_id: "th-release",
        status: "succeeded",
        trigger_source: "manual",
        summary: "已生成今日空间早报并同步到发布群",
        error_message: null,
        output_message_id: "msg-trig-1",
        started_at: "2026-04-02T10:35:00.000Z",
        finished_at: "2026-04-02T10:35:02.000Z",
      },
    ]),
    ...overrides,
  };
}

describe("botsData pure helpers", () => {
  test("aligns harness_engine default to zeroclaw and gracefully displays legacy builtin/react", () => {
    expect(DEFAULT_HARNESS_ENGINE).toBe("zeroclaw");
    expect(HARNESS_ENGINES[0]).toBe("zeroclaw");
    expect(HARNESS_ENGINES).toContain("react");
    expect(BOT_ROLE_PRESETS.find((p) => p.id === "researcher")?.defaultEngine).toBe("zeroclaw");

    expect(normalizeHarnessEngine(undefined)).toBe("zeroclaw");
    expect(normalizeHarnessEngine("")).toBe("zeroclaw");
    expect(normalizeHarnessEngine("builtin")).toBe("zeroclaw");
    expect(normalizeHarnessEngine("BUILTIN")).toBe("zeroclaw");
    expect(normalizeHarnessEngine("zeroclaw")).toBe("zeroclaw");
    expect(normalizeHarnessEngine("react")).toBe("react");
    expect(normalizeHarnessEngine("claude")).toBe("claude");

    expect(formatHarnessEngineLabel("zeroclaw")).toBe("内置 ZeroClaw（默认）");
    expect(formatHarnessEngineLabel("builtin")).toBe("内置 ZeroClaw（默认）");
    expect(formatHarnessEngineLabel("")).toBe("内置 ZeroClaw（默认）");
    expect(formatHarnessEngineLabel("react")).toBe("轻量 ReAct");
    expect(formatHarnessEngineLabel("claude")).toBe("Claude");
    expect(formatHarnessEngineLabel("acp")).toBe("ACP");
  });

  test("parses @mention queries, inserts mentions cleanly, and filters enabled bots", () => {
    expect(extractAtMentionQuery("请帮忙看下 @dev")).toBe("dev");
    expect(extractAtMentionQuery("@")).toBe("");
    expect(extractAtMentionQuery("普通文本")).toBeNull();

    expect(insertAtMention("请帮忙 @dev", "dev-buddy")).toBe("请帮忙 @dev-buddy ");
    expect(insertAtMention("", "all")).toBe("@all ");

    const matches = filterBotsForMention(SAMPLE_BOTS, "table");
    expect(matches.map((b) => b.slug)).toEqual(["table-assistant"]);
  });

  test("builds 6-item RBAC capability matrix and serializes enabled bindings", () => {
    const existing: BotPluginBinding[] = [
      {
        id: "b1",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "core.workspace",
        plugin_driver: "builtin",
        allowed_capabilities: ["read", "write"],
        required_role: "member",
        hitl_required: true,
        enabled: true,
        created_at: "2026-04-02T00:00:00Z",
        updated_at: "2026-04-02T00:00:00Z",
      },
    ];
    const draft = buildCapabilityDraft(existing);
    expect(draft.length).toBe(6);
    expect(BOT_CAPABILITY_MATRIX.map((c) => c.pluginId)).toEqual([
      "core.workspace",
      "core.tables",
      "mcp",
      "skill",
      "sidecar",
      "wasm",
    ]);

    const inputs = toBindingInputs(draft);
    expect(inputs.length).toBe(1);
    expect(inputs[0].plugin_id).toBe("core.workspace");
    expect(inputs[0].hitl_required).toBe(true);
  });

  test("locates existing 1:1 direct thread for a bot", () => {
    expect(findDirectThreadForBot(SAMPLE_THREADS, "bot-data")?.id).toBe("th-direct-data");
    expect(findDirectThreadForBot(SAMPLE_THREADS, "bot-dev")).toBeUndefined();
  });

  test("exposes 4 trigger presets, event labels, and validates 5-field cron expressions", () => {
    expect(BOT_TRIGGER_PRESETS.length).toBe(4);
    expect(BOT_TRIGGER_PRESETS.map((p) => p.id)).toEqual([
      "daily-brief",
      "hourly-patrol",
      "file-ingested",
      "webhook-intake",
    ]);
    expect(BOT_TRIGGER_PRESETS[0].cronExpr).toBe("0 9 * * *");
    expect(BOT_TRIGGER_PRESETS[1].cronExpr).toBe("0 * * * *");
    expect(BOT_TRIGGER_PRESETS[2].eventType).toBe("file.ingested");
    expect(BOT_TRIGGER_PRESETS[3].eventType).toBe("webhook.received");
    expect(BOT_TRIGGER_EVENT_LABELS["file.ingested"]).toBe("新文件入库");
    expect(BOT_TRIGGER_EVENT_LABELS["webhook.received"]).toBe("Webhook 到达");

    expect(validateCronExpr("0 9 * * *").valid).toBe(true);
    expect(validateCronExpr("0 * * * *").valid).toBe(true);
    expect(validateCronExpr("*/15 9-18 * * 1-5").valid).toBe(true);
    expect(validateCronExpr("0,30 8,20 1 * *").valid).toBe(true);

    expect(validateCronExpr("").valid).toBe(false);
    expect(validateCronExpr("0 9 * *").valid).toBe(false);
    expect(validateCronExpr("0 9 * * * *").valid).toBe(false);
    expect(validateCronExpr("0 9 foo * *").valid).toBe(false);

    expect(formatTriggerDateTime(null)).toBe("未记录");
    expect(formatTriggerDateTime("not-a-date")).toBe("未记录");

    const sampleTriggers: BotTriggerDto[] = [
      {
        id: "t1",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-data",
        thread_id: null,
        name: "每小时巡检",
        kind: "cron",
        cron_expr: "0 * * * *",
        event_type: null,
        prompt_template: "巡检",
        enabled: true,
        require_hitl: false,
        last_run_at: null,
        next_run_at: null,
        last_status: "idle",
        created_by: "user-1",
        created_at: "2026-04-02T00:00:00Z",
        updated_at: "2026-04-02T00:00:00Z",
      },
      {
        id: "t2",
        org_id: "org-1",
        space_id: "default",
        bot_id: "bot-dev",
        thread_id: null,
        name: "手动试跑",
        kind: "manual",
        cron_expr: null,
        event_type: null,
        prompt_template: "手动",
        enabled: true,
        require_hitl: false,
        last_run_at: null,
        next_run_at: null,
        last_status: "idle",
        created_by: "user-1",
        created_at: "2026-04-02T00:00:00Z",
        updated_at: "2026-04-02T00:00:00Z",
      },
    ];
    expect(hasActiveDutyTrigger(sampleTriggers, "bot-data")).toBe(true);
    expect(hasActiveDutyTrigger(sampleTriggers, "bot-dev")).toBe(false);
  });

  test("summarizes trigger sop_graph_json into restrained step count and ordered node titles", () => {
    const summary = summarizeTriggerSopGraph({
      nodes: [
        { step: 2, title: "核对字段异常" },
        { step: 1, title: "拉取台账数据" },
        { step: 3, title: "生成巡检摘要" },
      ],
    });
    expect(summary?.stepCount).toBe(3);
    expect(summary?.badgeLabel).toBe("SOP · 3 步");
    expect(summary?.detailText).toBe("拉取台账数据 → 核对字段异常 → 生成巡检摘要");

    const longSummary = summarizeTriggerSopGraph(
      JSON.stringify({
        nodes: [
          { step: 1, title: "采集日志" },
          { step: 2, title: "归类异常" },
          { step: 3, title: "生成报告" },
          { step: 4, title: "发送通知" },
        ],
      }),
    );
    expect(longSummary?.badgeLabel).toBe("SOP · 4 步");
    expect(longSummary?.detailText).toBe("采集日志 → 归类异常 → 生成报告 等 4 步");

    expect(summarizeTriggerSopGraph(null)).toBeNull();
    expect(summarizeTriggerSopGraph({ nodes: [] })).toBeNull();
    expect(summarizeTriggerSopGraph("not-json")).toBeNull();

    expect(taskStatusLabel("running")).toBe("进行中");
    expect(taskStatusLabel("completed")).toBe("已完成");
    expect(taskStatusLabel("pending")).toBe("待执行");
    expect(triggerSourceLabel("manual")).toBe("手动试跑");
    expect(triggerSourceLabel("cron")).toBe("定时触发");
  });

  test("splits fenced code blocks and parses tool_trace segments & approval IDs", () => {
    const raw = [
      "```tool_trace",
      '[{"tool_name":"core.workspace.search","summary":"检索空间知识库","status":"completed"},{"tool_name":"core.tables.write","summary":"写入数据表待人工审批","status":"pending_approval","approval_id":"apr-99"}]',
      "```",
      "已完成核查：",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const segments = parseMessageSegments(raw);
    expect(segments.length).toBe(3);
    expect(segments[0].kind).toBe("tool_trace");
    if (segments[0].kind === "tool_trace") {
      expect(segments[0].steps.length).toBe(2);
      expect(segments[0].steps[0].summary).toBe("检索空间知识库");
      expect(segments[0].steps[1].approvalId).toBe("apr-99");
      expect(segments[0].steps[1].status).toBe("pending_approval");
    }
    expect(segments[1].kind).toBe("text");
    expect(segments[2].kind).toBe("code");
    if (segments[2].kind === "code") {
      expect(segments[2].language).toBe("ts");
      expect(segments[2].code).toBe("const ok = true;");
    }
    expect(extractApprovalIdsFromContent(raw)).toEqual(["apr-99"]);

    const plainSteps = parseToolTraceBlock("- [running] 正在检索空间知识库…\n- [failed] 外部接口超时");
    expect(plainSteps.length).toBe(2);
    expect(plainSteps[0].status).toBe("running");
    expect(plainSteps[1].status).toBe("failed");
    expect(formatQuotedMessage("研发搭子", "第一行\n第二行")).toBe("> 研发搭子：第一行 第二行\n\n");
  });

  test("reduces SSE bot_reply_delta, bot_tool_step, and bot_activity events cleanly", () => {
    const parsedDelta = parseBotSystemEvent({
      rev: 10,
      type: "bot_reply_delta",
      space_id: "default",
      payload: {
        thread_id: "th-1",
        bot_id: "bot-dev",
        bot_slug: "dev-buddy",
        bot_name: "研发搭子",
        delta: "第一段",
        done: false,
      },
    });
    expect(parsedDelta?.type).toBe("bot_reply_delta");

    const s1 = reduceBotReplyDelta({}, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      bot_name: "研发搭子",
      delta: "第一段",
      done: false,
    });
    const s2 = reduceBotReplyDelta(s1, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      bot_name: "研发搭子",
      delta: "，第二段",
      done: true,
    });
    expect(s2["th-1:bot-dev"].content).toBe("第一段，第二段");
    expect(s2["th-1:bot-dev"].done).toBe(true);
    expect(Object.keys(clearCompletedStreamsForThread(s2, "th-1")).length).toBe(0);

    const t1 = reduceBotToolStep({}, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      tool_name: "core.workspace.search",
      summary: "正在检索空间知识库…",
      status: "running",
    });
    const t2 = reduceBotToolStep(t1, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      tool_name: "core.workspace.search",
      summary: "已检索 3 篇知识库文档",
      status: "completed",
    });
    expect(t2["th-1"].length).toBe(1);
    expect(t2["th-1"][0].status).toBe("completed");
    expect(t2["th-1"][0].summary).toBe("已检索 3 篇知识库文档");

    const dots1 = reduceBotAttentionDots({}, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      action: "reply",
      summary: "有新回复",
      attention_dot: "unread",
    });
    expect(dots1["bot-dev"]).toBe("unread");
    const dots2 = reduceBotAttentionDots(dots1, {
      space_id: "default",
      thread_id: "th-1",
      bot_id: "bot-dev",
      action: "approval",
      summary: "等待审批",
      attention_dot: "pending_approval",
    });
    expect(dots2["bot-dev"]).toBe("pending_approval");
    expect(dots2["th-1"]).toBe("pending_approval");

    const parsedThinking = parseBotSystemEvent({
      rev: 11,
      type: "bot_thinking_delta",
      space_id: "default",
      payload: {
        room_id: "th-1",
        bot_id: "bot-dev",
        message_id: "m-think-1",
        delta: "分析发布差异",
        done: false,
        elapsed_ms: 1200,
      },
    });
    expect(parsedThinking?.type).toBe("bot_thinking_delta");
    if (parsedThinking?.type === "bot_thinking_delta") {
      expect(parsedThinking.payload.room_id).toBe("th-1");
      expect(parsedThinking.payload.thread_id).toBe("th-1");
      const th1 = reduceBotThinkingDelta({}, parsedThinking.payload, 2000);
      expect(th1["th-1:bot-dev"].thinking).toBe("分析发布差异");
      expect(th1["th-1:bot-dev"].thinking_done).toBe(false);
      const th2 = reduceBotThinkingDelta(
        th1,
        { ...parsedThinking.payload, delta: "", done: true, elapsed_ms: 2500 },
        3300,
      );
      expect(th2["th-1:bot-dev"].thinking_done).toBe(true);
      expect(th2["th-1:bot-dev"].thinking_elapsed_ms).toBe(2500);
    }
  });
  test("parses semantic path:line / #L30-L35 links, blocks traversal, and preserves Markdown code fences in splitToolTraceSections", () => {
    expect(parseFileLineLink("src/views/BotsView.tsx:42")).toEqual({
      raw: "src/views/BotsView.tsx:42",
      path: "src/views/BotsView.tsx",
      startLine: 42,
      endLine: undefined,
      col: undefined,
    });
    expect(parseFileLineLink("apps/NSH/src/ui/motion.ts#L30-L35")).toEqual({
      raw: "apps/NSH/src/ui/motion.ts#L30-L35",
      path: "apps/NSH/src/ui/motion.ts",
      startLine: 30,
      endLine: 35,
      col: undefined,
    });
    expect(parseFileLineLink("src/main.tsx:12:4")?.col).toBe(4);
    expect(parseFileLineLink("../../etc/passwd:1")).toBeNull();
    expect(parseFileLineLink("https://example.com/a.ts:10")).toBeNull();

    const linked = linkifyFileLineRefs("请查看 src/views/BotsView.tsx:42 与 apps/NSH/src/ui/motion.ts#L30-L35。");
    expect(linked).toContain("fdb-file://src%2Fviews%2FBotsView.tsx#L42");
    expect(linked).toContain("fdb-file://apps%2FNSH%2Fsrc%2Fui%2Fmotion.ts#L30-L35");

    const sections = splitToolTraceSections(
      "```tool_trace\n[{\"tool_name\":\"core.workspace.search\",\"summary\":\"检索文档\",\"status\":\"completed\"}]\n```\n说明：\n```ts\nconst x = 1;\n```",
    );
    expect(sections.length).toBe(2);
    expect(sections[0].kind).toBe("tool_trace");
    expect(sections[1].kind).toBe("markdown");
    if (sections[1].kind === "markdown") {
      expect(sections[1].content).toContain("```ts");
    }
  });

  test("classifies 429/Auth/Quota errors, evaluates Bot trigger preflight, and resolves roster resize & MCP/MemoryHub bindings", () => {
    const rateErr = classifyBotsError(
      new ApiError(429, "Too many requests", "rate_limited", { retry_after_sec: 12 }),
    );
    expect(rateErr.kind).toBe("rate_limited");
    expect(rateErr.retryAfterSec).toBe(12);
    expect(rateErr.canSwitchModel).toBe(true);

    const authErr = classifyBotsError(new ApiError(401, "Invalid key", "auth_failed"));
    expect(authErr.kind).toBe("auth_failed");
    expect(authErr.canOpenProviders).toBe(true);

    const quotaErr = classifyBotsError(new ApiError(402, "Quota exceeded", "insufficient_quota"));
    expect(quotaErr.kind).toBe("quota_exhausted");
    expect(quotaErr.canOpenProviders).toBe(true);

    const disabledProv: ProviderSummary = {
      id: "p1",
      org_id: "org-1",
      name: "OpenAI",
      kind: "openai_compatible",
      base_url: "https://api.openai.com",
      default_model: "gpt-5",
      models: ["gpt-5"],
      has_api_key: true,
      is_default: true,
      enabled: false,
      created_at: "",
      updated_at: "",
    };
    const blocked = evaluateBotTriggerPreflight({
      providers: [disabledProv],
      providersLoaded: true,
      selectedBot: SAMPLE_BOTS[0],
      gatewayModels: [],
      mcpServers: [],
      bindings: [],
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.issues[0]?.code).toBe("no_enabled_provider");

    const okPreflight = evaluateBotTriggerPreflight({
      providers: [{ ...disabledProv, enabled: true }],
      providersLoaded: true,
      selectedBot: SAMPLE_BOTS[1],
      gatewayModels: [],
      mcpServers: [],
      bindings: [],
    });
    expect(okPreflight.blocked).toBe(false);
    expect(okPreflight.ready).toBe(true);

    // ZC-17 magnetic snap-collapse < 148px preserves lastExpandedWidth
    const snapped = resolveBotsRosterResize(132, 290);
    expect(snapped.collapsed).toBe(true);
    expect(snapped.lastExpandedWidth).toBe(290);
    expect(resolveBotsRosterResize(320, 290)).toEqual({
      collapsed: false,
      width: 320,
      lastExpandedWidth: 320,
    });

    // ZC-22 Space MemoryHub & dynamic PG17 MCP bindings merge
    const sampleMcp: McpServerSummary = {
      id: "mcp-1",
      org_id: "org-1",
      space_id: "default",
      name: "Repo MCP",
      transport: "http",
      endpoint_url: "http://127.0.0.1:9001",
      args: [],
      has_headers_secret: false,
      enabled: true,
      allow_private: true,
      consecutive_failures: 0,
      discovered_tools: [{ name: "t1", description: "", input_schema: {}, read_only: true }],
      disabled_tools: [],
      tool_stats: {},
      created_at: "",
      updated_at: "",
    };
    const existingBindings: BotPluginBinding[] = [
      {
        id: "b-mem",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "core.memory",
        plugin_driver: "builtin",
        allowed_capabilities: ["read"],
        required_role: "member",
        hitl_required: false,
        enabled: true,
        created_at: "",
        updated_at: "",
      },
      {
        id: "b-mcp",
        org_id: "org-1",
        bot_id: "bot-dev",
        plugin_id: "mcp:mcp-1",
        plugin_driver: "mcp",
        allowed_capabilities: ["invoke"],
        required_role: "member",
        hitl_required: true,
        enabled: true,
        created_at: "",
        updated_at: "",
      },
    ];
    const memDraft = extractMemoryHubBinding(existingBindings);
    expect(memDraft.enabled).toBe(true);
    const mcpRows = buildMcpServerDraftRows([sampleMcp], existingBindings);
    expect(mcpRows[0].enabled).toBe(true);
    expect(mcpRows[0].hitlRequired).toBe(true);
    const merged = mergeAllBotBindingInputs(buildCapabilityDraft(existingBindings), memDraft, mcpRows);
    expect(merged.map((m) => m.plugin_id)).toEqual(["core.memory", "mcp:mcp-1"]);

    // ZC-14 Live tracker & ZC-16 token estimator & ZC-17 scroll LRU cache
    const tracker = createLiveMessageTracker();
    tracker.seedHistorical(["old-1"]);
    expect(tracker.isLive("old-1")).toBe(false);
    tracker.markLive("new-1");
    expect(tracker.isLive("new-1")).toBe(true);
    tracker.settle("new-1");
    expect(tracker.isLive("new-1")).toBe(false);

    expect(estimateBotThreadTokens([], [])).toBe(0);
    const cache = createThreadScrollCache(2);
    cache.set("t1", { index: 1, offset: 40, atBottom: false });
    cache.set("t2", { index: 2, offset: 80, atBottom: false });
    cache.set("t3", { index: 3, offset: 120, atBottom: false });
    expect(cache.get("t1")).toBeUndefined();
    expect(cache.get("t3")?.index).toBe(3);
  });

  test("handles LocalHarnessBinding normalization, serialization, badges, and DiffPatch parsing", () => {
    expect(LOCAL_HARNESS_KINDS).toEqual(["zeroclaw", "claude", "codex", "pi", "acp"]);
    expect(localHarnessEngineIconId("zeroclaw")).toBe("fdbase");
    expect(localHarnessEngineIconId("claude")).toBe("claude");
    expect(formatLocalHarnessLabel("zeroclaw")).toBe("内置 ZeroClaw");

    const normalized = normalizeLocalHarnessBinding({
      harness: "claude",
      compute_node_id: " desktop-mac ",
      workspace_dir: " apps/NSH ",
      fallback_to_cloud: false,
    });
    expect(normalized).toEqual({
      harness: "claude",
      compute_node_id: "desktop-mac",
      workspace_dir: "apps/NSH",
      fallback_to_cloud: false,
    });

    expect(
      serializeLocalHarnessBinding({
        enabled: false,
        harness: "zeroclaw",
        computeNodeId: "node-1",
        workspaceDir: "",
        fallbackToCloud: true,
      }),
    ).toBeNull();

    expect(
      serializeLocalHarnessBinding({
        enabled: true,
        harness: "zeroclaw",
        computeNodeId: " desktop-mac ",
        workspaceDir: " services/api ",
        fallbackToCloud: true,
      }),
    ).toEqual({
      harness: "zeroclaw",
      compute_node_id: "desktop-mac",
      workspace_dir: "services/api",
      fallback_to_cloud: true,
    });

    const readyBadge = formatLocalHarnessBadge(normalized, {
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      harness_engine: "claude",
      local_harness_binding: normalized,
      node_online: true,
      routing_mode: "local_ready",
      status_message: "在线",
    });
    expect(readyBadge?.tone).toBe("success");
    expect(readyBadge?.label).toBe("本机就绪 · Claude · desktop-mac");

    const offlineBadge = formatLocalHarnessBadge(normalized, {
      bot_id: "bot-dev",
      bot_slug: "dev-buddy",
      harness_engine: "claude",
      local_harness_binding: normalized,
      node_online: false,
      routing_mode: "local_unavailable",
      status_message: "离线",
    });
    expect(offlineBadge?.tone).toBe("danger");

    const diffJson = JSON.stringify({
      diff_patches: [
        {
          path: "apps/NSH/src/views/BotsView.tsx",
          diff: "@@ -1,2 +1,3 @@\n-old line\n+new line 1\n+new line 2",
        },
      ],
    });
    const parsedDiff = parseDiffPatchBlock(diffJson);
    expect(parsedDiff?.patches.length).toBe(1);
    expect(parsedDiff?.patches[0].path).toBe("apps/NSH/src/views/BotsView.tsx");
    expect(countDiffPatchStats(parsedDiff?.patches[0].diff ?? "")).toEqual({
      added: 2,
      deleted: 1,
    });

    const diffSegments = parseMessageSegments(
      `本机执行完成：\n\`\`\`diff_patch\n${diffJson}\n\`\`\``,
    );
    expect(diffSegments.length).toBe(2);
    expect(diffSegments[1].kind).toBe("diff_patch");
  });
});

describe("BotsView (headless UI integration against core.bots OpenAPI contracts)", () => {
  test("renders roster rooms & bots, switches between room and bot direct chat", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");
    await app.waitFor("id:bots-bot-bot-dev");
    await app.waitFor("id:bots-msg-msg-2");

    expect(app.texts()).toContain("版本发布评审群");
    expect(app.texts()).toContain("研发搭子");
    expect(app.texts()).toContain("@dev-buddy");
    expect(app.texts()).toContain("已核对完毕，所有 core.bots 路由均在契约内。");

    await app.press("id:bots-bot-bot-data");
    await app.waitFor("id:bots-msg-msg-data-1");
    expect(app.texts()).toContain("台账字段巡检已完成，无异常记录。");

    await app.press("id:bots-thread-th-release");
    await app.waitFor("id:bots-msg-msg-1");
  });

  test("supports @mention quick insertion and sending message", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    await app.press("id:bots-mention-trigger");
    await app.waitFor("id:bots-mention-picker");
    expect(app.texts()).toContain("@all 全体同事");

    await app.press("id:bots-mention-dev-buddy");
    await app.press("id:bots-send-btn");
    await app.waitFor("id:bots-msg-msg-4");
    expect(app.texts()).toContain("收到，正在汇总当前门禁状态。");
  });

  test("creates a new AI colleague via 30s preset dialog", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-bot-bot-dev");

    await app.press("id:bots-new-bot-btn");
    await app.waitFor("id:bots-create-bot-dialog");
    await app.press("id:bots-preset-researcher");
    await app.press("id:bots-create-advanced-toggle");
    await app.waitFor("id:bots-create-advanced-section");
    await app.waitFor("id:bots-create-engine-zeroclaw");

    await app.press("id:bots-create-bot-submit");
    await app.waitFor("id:bots-bot-bot-researcher");
    expect(app.texts()).toContain("知识研究员");
    expect(app.texts()).toContain("@kb-researcher");
  });

  test("opens settings & RBAC permissions drawer to save bindings and opens team-tasks drawer", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-bot-bot-dev");

    await app.press("id:bots-open-settings-btn");
    await app.waitFor("id:bots-settings-drawer");
    await app.waitFor("id:bots-cap-row-core.workspace");
    await app.waitFor("id:bots-cap-row-wasm");

    await app.press("id:bots-engine-codex");
    await app.press("id:bots-cap-mcp");
    await app.press("id:bots-settings-save-btn");
    await app.waitFor("text:已保存 研发搭子 设定与权限");
    await app.press("id:bots-settings-close-btn");

    await app.press("id:bots-open-tasks-btn");
    await app.waitFor("id:bots-tasks-drawer");
    await app.waitFor("id:bots-task-item-task-1");
    expect(app.texts()).toContain("核对 Q2 指标台账差异");
    expect(app.texts()).toContain("正在比对 12 条台账记录");
    expect(app.texts()).toContain("进行中");
  });

  test("manages autonomous duty triggers: roster badge, preset create, toggle, run now & message sync", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-bot-bot-data");

    await app.waitFor("id:bots-duty-bot-data");
    expect(app.texts()).toContain("值班中");

    await app.press("id:bots-open-triggers-btn");
    await app.waitFor("id:bots-triggers-drawer");

    await app.press("id:bots-triggers-pick-bot-data");
    await app.waitFor("id:bots-trigger-sop-trig-existing");
    expect(app.texts()).toContain("SOP · 3 步");
    expect(app.texts()).toContain("拉取台账数据 → 核对字段异常 → 生成巡检摘要");
    await app.press("id:bots-triggers-pick-bot-dev");

    await app.press("id:bots-trigger-new-btn");
    await app.waitFor("id:bots-trigger-create-form");
    await app.press("id:bots-trigger-preset-daily-brief");
    await app.press("id:bots-trigger-create-submit");

    await app.waitFor("id:bots-trigger-card-trig-daily");
    await app.waitFor("id:bots-duty-bot-dev");
    expect(app.texts()).toContain("每日早报");
    expect(app.texts()).toContain("0 9 * * *");

    await app.press("id:bots-trigger-toggle-trig-daily");
    await app.waitFor("text:已停用触发器：每日早报");

    await app.press("id:bots-trigger-run-trig-daily");
    await app.waitFor("id:bots-trigger-run-row-run-1");
    await app.waitFor("id:bots-msg-msg-trig-1");
    expect(app.texts()).toContain("已生成今日空间早报并同步到发布群");
    expect(app.texts()).toContain("【每日早报】过去 24 小时新增 3 篇文档，所有门禁绿色通过。");
  });

  test("renders streaming delta bubble, unified ToolGroupBlock, CodeBlock toolbar, quote reply & shared HitlApprovalCard", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-msg-msg-2");

    // 1. Historical tool_trace renders via unified ToolGroupBlock
    expect(app.texts()).toContain("检索空间知识库");
    expect(app.texts()).toContain("写入数据表待人工审批");

    // 2. Upgraded CodeBlockCard toolbar: wrap, line numbers gutter, Save-as-Page & width-locked ToneCopyButton
    await app.waitFor("id:bots-msg-msg-2-code-0-copy");
    await app.press("id:bots-msg-msg-2-code-0-lines");
    await app.waitFor("id:bots-msg-msg-2-code-0-gutter");
    await app.press("id:bots-msg-msg-2-code-0-wrap");
    await app.press("id:bots-msg-msg-2-code-0-copy");
    await app.waitFor("text:已复制");
    await app.press("id:bots-msg-msg-2-code-0-save-page");
    await app.waitUntil(() =>
      app.texts().some((txt) => txt.includes("已保存代码片段至文档")),
    );

    await app.press("id:bots-msg-msg-2-quote");
    await app.waitFor("id:bots-quote-banner");
    await app.press("id:bots-quote-clear");
    expect(app.shows("id:bots-quote-banner")).toBe(false);

    // 4. Unified inline HITL approval card calls POST /api/v1/approvals/apr-bot-1/decide
    await app.waitFor("id:inline-approval-apr-bot-1");
    await app.press("id:approval-approve-apr-bot-1");
    await app.waitFor("text:已批准操作");

    await app.press("id:harness-emit-delta");
    await app.waitFor("id:bots-stream-bot-dev");
    await app.waitUntil(() => app.texts().join(" ").includes("正在实时吐字检查发布清单…"));

    await app.press("id:harness-emit-tool-step");
    await app.waitFor("id:bots-stream-bot-dev-live-trace");

    // 1:1 direct thread activity surfaces on the bot row dot and clears on opening direct chat
    await app.press("id:harness-emit-activity");
    await app.waitFor("id:bots-dot-bot-data");
    await app.press("id:bots-bot-bot-data");
    await app.waitFor("id:bots-msg-msg-data-1");
    expect(app.shows("id:bots-dot-bot-data")).toBe(false);
  });

  test("ZC-06 & ZC-29: stops live bot generation cleanly preserving partial content and displays SSE reconnect banner", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    // 1. Live streaming activates Stop button; pressing Stop immediately halts generation and preserves partial text
    await app.press("id:harness-emit-delta");
    await app.waitFor("id:bots-stream-bot-dev");
    await app.waitFor("id:bots-stop-btn");
    await app.press("id:bots-stop-btn");
    await app.waitFor("text:已停止生成");
    await app.waitFor("id:bots-partial-interrupted-banner");
    expect(app.texts().join(" ")).toContain("正在实时吐字检查发布清单…");
    expect(app.shows("id:bots-stop-btn")).toBe(false);

    // 2. SSE disconnect shows reconnect banner and clears on retry
    await app.press("id:harness-emit-sse-reconnecting");
    await app.waitFor("id:bots-sse-reconnect-banner");
    await app.press("id:bots-sse-retry-btn");
    await app.waitUntil(() => !app.shows("id:bots-sse-reconnect-banner"));
  });

  test("ZC-29: HTTP 429 send failure renders inline actionable recovery banner without polluting messages", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork({
        "POST */api/v1/spaces/default/bots/threads/th-release/messages": jsonResp(
          {
            error: "Rate limit exceeded",
            error_code: "rate_limited",
            retry_after_sec: 12,
          },
          429,
        ),
      }),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    await app.type("id:bots-composer-input", "触发限流恢复测试");
    await app.press("id:bots-send-btn");
    await app.waitFor("id:bots-inline-recovery-banner");
    await app.waitFor("id:bots-recovery-switch-model-btn");
    await app.waitFor("id:bots-recovery-retry-btn");
    expect(app.texts().join(" ")).toContain("触发限流");
  });

  test("ZC-22 & ZC-32: exposes bot model + PG17 MCP + Space MemoryHub in drawer and blocks duty triggers when no LLM provider is enabled", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork({
        "GET */api/v1/providers": jsonResp([]),
        "GET */api/v1/gateway/models": jsonResp({ models: [] }),
      }),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-bot-bot-dev");

    // 1. Settings drawer shows dedicated model section, pinned Space MemoryHub & real PG17 MCP row
    await app.press("id:bots-open-settings-btn");
    await app.waitFor("id:bots-settings-drawer");
    await app.waitFor("id:bots-model-binding-section");
    await app.waitFor("id:bots-memory-hub-card");
    await app.waitFor("id:bots-cap-core.memory");
    await app.waitFor("id:bots-mcp-row-mcp-1");
    expect(app.texts()).toContain("PG17 Repo Tools");

    // 2. Triggers drawer runs Provider preflight and blocks enabling triggers when no provider is configured
    await app.press("id:bots-drawer-tab-triggers");
    await app.waitFor("id:bots-triggers-drawer");
    await app.waitFor("id:bots-triggers-preflight-warning");
    await app.waitFor("id:bots-triggers-open-providers-btn");
    expect(app.texts().join(" ")).toContain("上线预检未通过");
    expect(app.texts()).toContain("前往设置 → 模型与供应商");
  });

  test("ZCode UX in BotsStreamPane: ReasoningBlock streaming & auto-collapse, ToolGroupBlock read grouping, ModelSelector + ThoughtLevel sync, and queued follow-up", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    await app.waitUntil(() => app.texts().includes("Claude Sonnet 4.5"));
    expect(app.texts()).toContain("中");
    await app.waitFor("id:bots-context-usage");

    await app.press("id:bots-model-trigger");
    await app.waitFor("id:bots-model-picker");
    expect(app.texts()).toContain("Anthropic");
    expect(app.texts()).toContain("OpenAI");
    await app.press("id:bots-model-opt-gpt-5");
    expect(app.shows("id:bots-model-picker")).toBe(false);
    await app.waitUntil(() => app.texts().includes("GPT-5"));
    expect(app.texts()).toContain("高");
    await app.press("id:bots-effort-cycle");
    await app.waitUntil(() => app.texts().includes("低"));

    await app.press("id:harness-emit-thinking-start");
    await app.waitFor("id:bots-stream-bot-dev-reasoning");
    expect(app.shows("id:bots-stream-bot-dev-reasoning-content")).toBe(false);
    await app.waitFor("id:bots-stream-bot-dev-reasoning-preview");
    expect(app.texts().join(" ")).toContain("正在分析版本发布清单和契约变更");

    await app.type("id:bots-composer-input", "请顺便检查变更日志");
    await app.waitFor("id:bots-enqueue-btn");
    await app.press("id:bots-enqueue-btn");
    await app.waitFor("id:bots-queue-bar");
    expect(app.texts()).toContain("请顺便检查变更日志");

    await app.press("id:harness-emit-read-group");
    await app.waitFor("id:bots-stream-bot-dev-live-group-toggle");
    expect(app.texts().join(" ")).toContain("已读取 2 项资源");
    await app.press("id:bots-stream-bot-dev-live-group-toggle");
    await app.waitFor("id:bots-stream-bot-dev-live-group-list");
    expect(app.texts()).toContain("检索发布规范文档");
    expect(app.texts()).toContain("读取变更日志");

    await app.press("id:harness-emit-thinking-done");
    expect(app.shows("id:bots-stream-bot-dev-reasoning-content")).toBe(false);
    expect(app.texts().join(" ")).toContain("已思考 3.4s");
  });

  test("binds local compute-node harness in create dialog & drawer, shows header/roster badges, L1 HITL gate & collapsible DiffPatch", async () => {
    const baseNet = buildBotsNetwork();
    const customNet: Record<string, StubResponse> = {
      ...baseNet,
      "GET */api/v1/approvals?space_id=default": jsonResp([
        {
          id: "apr-node-1",
          conversation_id: "th-release",
          title: "本机节点执行 node_run_task",
          action_kind: "node_run_task",
          summary: "在 desktop-mac-studio 上通过 ZeroClaw 运行测试并生成补丁",
          risk_level: "high",
          status: "pending",
          created_at: "2026-04-02T09:52:00.000Z",
        },
      ]),
      "GET */api/v1/spaces/default/bots/threads/th-release/messages*": jsonResp([
        {
          id: "msg-diff-1",
          org_id: "org-1",
          thread_id: "th-release",
          sender_type: "bot",
          sender_user_id: null,
          sender_bot_id: "bot-dev",
          content:
            "已完成本机算力节点代码修改：\n```diff_patch\n" +
            JSON.stringify({
              diff_patches: [
                {
                  path: "apps/NSH/src/views/BotsView.tsx",
                  diff: "@@ -10,2 +10,3 @@\n-const x = 1;\n+const x = 2;\n+const y = 3;",
                },
              ],
            }) +
            "\n```",
          mentioned_bot_slugs: [],
          is_summary: false,
          rev: 1,
          created_at: "2026-04-02T09:55:00.000Z",
        },
      ]),
    };

    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: customNet,
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-header-harness-badge");
    await app.waitFor("id:bots-header-hitl-hint");
    await app.waitFor("id:bots-roster-harness-bot-dev");
    expect(app.texts().join(" ")).toContain("本机就绪 · 内置 ZeroClaw · desktop-mac-studio");
    expect(app.texts()).toContain("L1 HITL");

    // L1 HITL approval card displays local gate badge for node_run_task
    await app.waitFor("id:inline-approval-hitl-gate-apr-node-1");
    expect(app.texts()).toContain("L1 HITL 本机门禁");

    // Collapsible DiffPatch viewer is collapsed by default and expands on click
    await app.waitFor("id:bots-msg-msg-diff-1-diff-1-toggle");
    expect(app.shows("id:bots-msg-msg-diff-1-diff-1-body")).toBe(false);
    await app.press("id:bots-msg-msg-diff-1-diff-1-toggle");
    await app.waitFor("id:bots-msg-msg-diff-1-diff-1-body");
    expect(app.texts().join(" ")).toContain("apps/NSH/src/views/BotsView.tsx");
    expect(app.texts().join(" ")).toContain("+const y = 3;");

    // Create bot dialog supports unified local compute-node harness mounting with node chips & allowed_roots quick-picks
    await app.press("id:bots-new-bot-btn");
    await app.waitFor("id:bots-create-local-harness-section");
    await app.press("id:bots-create-routing-local");
    await app.waitFor("id:bots-create-local-harness-fields");
    await app.waitFor("id:bots-create-local-harness-zeroclaw");
    await app.waitFor("id:bots-create-local-node-auto");
    await app.waitFor("id:bots-create-local-node-pick-desktop-mac-studio");
    await app.press("id:bots-create-local-node-pick-desktop-mac-studio");
    await app.waitFor("id:bots-create-local-root-pick-0");
    await app.press("id:bots-create-local-root-pick-0");
    await app.press("id:bots-create-local-wt-always");
    await app.press("id:bots-create-local-concurrency-inc");
    await app.press("id:bots-create-bot-cancel");

    // Settings drawer consolidates into ONE authoritative local-harness section (no duplicate ghost section)
    await app.press("id:bots-header-harness-badge");
    await app.waitFor("id:bots-drawer-local-harness-section");
    expect(app.shows("id:bots-local-harness-section")).toBe(false);
    await app.waitFor("id:bots-drawer-local-harness-fields");
    await app.waitFor("id:bots-drawer-local-node-auto");
    await app.waitFor("id:bots-drawer-local-node-pick-desktop-mac-studio");
    await app.waitFor("id:bots-drawer-local-node-pick-linux-build-box");
    await app.waitFor("id:bots-drawer-local-root-pick-0");
    await app.press("id:bots-drawer-local-root-pick-0");
    await app.press("id:bots-drawer-local-harness-claude");
    await app.press("id:bots-drawer-local-wt-always");
    await app.press("id:bots-drawer-local-concurrency-inc");
    await app.press("id:bots-settings-save-btn");
    await app.waitFor("text:已保存 研发搭子 设定与权限");
  });

  test("renders harness_status as clean Tone UI banner (no raw JSON) and system approval diff_patch via DiffPatchCollapsible", async () => {
    const noticeMsg =
      "本地算力节点「desktop-mac-studio」(zeroclaw) 当前离线，已启用 fallback_to_cloud，自动降级为云端执行。";
    const statusJson = JSON.stringify({
      routing_mode: "fallback_to_cloud",
      harness: "zeroclaw",
      compute_node_id: "desktop-mac-studio",
      node_online: false,
      fallback_to_cloud: true,
      message: noticeMsg,
    });
    const baseNet = buildBotsNetwork();
    const customNet: Record<string, StubResponse> = {
      ...baseNet,
      "GET */api/v1/spaces/default/bots/threads/th-release/messages*": jsonResp([
        {
          id: "msg-harness-1",
          org_id: "org-1",
          thread_id: "th-release",
          sender_type: "bot",
          sender_user_id: null,
          sender_bot_id: "bot-dev",
          content: `\`\`\`harness_status\n${statusJson}\n\`\`\`\n\n> ${noticeMsg}\n\n已在云端完成核验并输出报告。`,
          mentioned_bot_slugs: [],
          is_summary: false,
          rev: 1,
          created_at: "2026-04-02T09:54:00.000Z",
        },
        {
          id: "msg-sys-diff-1",
          org_id: "org-1",
          thread_id: "th-release",
          sender_type: "system",
          sender_user_id: null,
          sender_bot_id: null,
          content:
            "已批准并完成本机节点执行：\n```diff_patch\n" +
            JSON.stringify({
              node_slug: "desktop-mac-studio",
              harness: "claude",
              diff_patches: [
                {
                  path: "server/crates/fdbase-mod-bots/src/domain.rs",
                  diff: "@@ -1,2 +1,3 @@\n-old\n+new\n+added",
                },
              ],
            }) +
            "\n```",
          mentioned_bot_slugs: [],
          is_summary: false,
          rev: 2,
          created_at: "2026-04-02T09:56:00.000Z",
        },
      ]),
    };

    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: customNet,
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-msg-msg-harness-1-harness-status-0");
    const allTexts = app.texts().join(" ");
    expect(allTexts).toContain("已回退云端");
    expect(allTexts).toContain("desktop-mac-studio");
    expect(allTexts).toContain("已在云端完成核验并输出报告。");
    expect(allTexts).not.toContain('"routing_mode"');

    // System approval callback message with diff_patch renders collapsible diff viewer cleanly
    await app.waitFor("id:bots-msg-msg-sys-diff-1-diff-1-toggle");
    await app.press("id:bots-msg-msg-sys-diff-1-diff-1-toggle");
    await app.waitFor("id:bots-msg-msg-sys-diff-1-diff-1-body");
    expect(app.texts().join(" ")).toContain("server/crates/fdbase-mod-bots/src/domain.rs");
  });

  // ── New E2E UI Regression Tests (7 Scenarios) ─────────────────────────

  test("1. strictly separates 1:1 direct threads from group rooms and filters by pending_approval / duty", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    // 1:1 direct thread `th-direct-data` must NOT appear in upper rooms list
    expect(app.shows("id:bots-thread-th-direct-data")).toBe(false);
    expect(app.shows("id:bots-bot-bot-data")).toBe(true);

    // Duty filter shows only bot-data (has enabled cron trigger) and hides bot-dev
    await app.press("id:bots-filter-duty");
    expect(app.shows("id:bots-bot-bot-data")).toBe(true);
    expect(app.shows("id:bots-bot-bot-dev")).toBe(false);

    // Emit pending_approval dot -> filter by pending_approval -> dot persists even after opening thread
    await app.press("id:bots-filter-all");
    await app.press("id:harness-emit-pending-approval");
    await app.waitFor("id:bots-dot-bot-data");
    await app.press("id:bots-filter-pending_approval");
    expect(app.shows("id:bots-bot-bot-data")).toBe(true);
    expect(app.shows("id:bots-bot-bot-dev")).toBe(false);

    // Opening the direct chat must NOT clear pending_approval dot
    await app.press("id:bots-bot-bot-data");
    await app.waitFor("id:bots-msg-msg-data-1");
    expect(app.shows("id:bots-dot-bot-data")).toBe(true);
  });

  test("2. zero-friction hire wizard pins ZeroClaw, pre-checks recommended capabilities, saves bindings, and opens 1:1 chat", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-new-bot-btn");

    await app.press("id:bots-new-bot-btn");
    await app.waitFor("id:bots-create-bot-dialog");
    await app.waitFor("id:bots-create-capabilities-section");
    await app.press("id:bots-preset-researcher");
    await app.waitFor("id:bots-create-cap-core.workspace");

    await app.press("id:bots-create-bot-submit");
    await app.waitFor("id:bots-bot-bot-researcher");
    // Auto-opened 1:1 direct chat with the newly hired researcher
    await app.waitUntil(() => app.texts().includes("与 知识研究员 直聊"));
  });

  test("3. deletes a colleague and a collaborative room via ConfirmDangerDialog two-step confirmation", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    // Delete group room via roster trash button + ConfirmDangerDialog
    await app.press("id:bots-thread-delete-th-release");
    await app.waitFor("id:bots-confirm-danger-dialog");
    await app.press("id:bots-confirm-danger-confirm");
    await app.waitFor("text:已删除群聊：版本发布评审群");
    expect(app.shows("id:bots-thread-th-release")).toBe(false);

    // Delete colleague via Settings danger zone + ConfirmDangerDialog
    await app.press("id:bots-bot-bot-data");
    await app.press("id:bots-open-settings-btn");
    await app.waitFor("id:bots-settings-delete-btn");
    await app.press("id:bots-settings-delete-btn");
    await app.waitFor("id:bots-confirm-danger-dialog");
    await app.press("id:bots-confirm-danger-confirm");
    await app.waitFor("text:已删除同事：数据台账助理");
    expect(app.shows("id:bots-bot-bot-data")).toBe(false);
  });

  test("4. Inspector full profile edit, 3-tier RBAC, dry-run access evaluator, space skills, and team-task completion", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-open-settings-btn");

    await app.press("id:bots-open-settings-btn");
    await app.waitFor("id:bots-section-identity");
    await app.waitFor("id:bots-skill-item-skill-release-check");

    // Expand prompt & adjust 3-tier RBAC level + HITL toggle
    await app.press("id:bots-settings-prompt-toggle");
    await app.waitFor("id:bots-settings-prompt-input");
    await app.press("id:bots-cap-level-core.workspace-admin");
    await app.press("id:bots-cap-hitl-core.workspace");

    // Dry-run RBAC evaluator
    await app.press("id:bots-rbac-eval-toggle");
    await app.waitFor("id:bots-rbac-eval-run");
    await app.press("id:bots-rbac-eval-run");
    await app.waitFor("id:bots-rbac-eval-result");
    expect(app.texts()).toContain("策略要求写入前人工审批");

    await app.press("id:bots-settings-save-btn");
    await app.waitFor("text:已保存 研发搭子 设定与权限");

    // Switch to Team Tasks tab and mark task-1 completed
    await app.press("id:bots-drawer-tab-tasks");
    await app.waitFor("id:bots-task-complete-task-1");
    await app.press("id:bots-task-complete-task-1");
    await app.waitFor("text:已更新协作任务状态");
    expect(app.texts()).toContain("已完成");
  });

  test("5. trigger edit backfill, Cron human preview, sandbox run, and output_message_id jump", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.press("id:bots-open-triggers-btn");
    await app.waitFor("id:bots-triggers-drawer");

    await app.press("id:bots-triggers-pick-bot-data");
    await app.waitFor("id:bots-trigger-edit-trig-existing");

    // Edit existing trigger -> form backfills name & shows cron human preview
    await app.press("id:bots-trigger-edit-trig-existing");
    await app.waitFor("id:bots-trigger-create-form");
    await app.press("id:bots-trigger-cron-mode-advanced");
    await app.waitFor("id:bots-trigger-cron-preview");
    expect(app.texts()).toContain("每小时整点");
    await app.press("id:bots-trigger-create-submit");
    await app.waitFor("text:已更新触发器：每小时台账巡检（已调优）");

    // Sandbox run with input_context & jump to output_message_id
    await app.press("id:bots-trigger-sandbox-toggle-trig-existing");
    await app.waitFor("id:bots-trigger-sandbox-input-trig-existing");
    await app.type("id:bots-trigger-sandbox-input-trig-existing", "仅校验近 1 小时台账变更");
    await app.press("id:bots-trigger-sandbox-run-trig-existing");
    await app.waitFor("id:bots-trigger-run-toggle-run-existing-1");
    await app.press("id:bots-trigger-run-toggle-run-existing-1");
    await app.waitFor("id:bots-trigger-run-jump-run-existing-1");
    await app.press("id:bots-trigger-run-jump-run-existing-1");
    await app.waitFor("id:bots-msg-msg-data-1");
  });

  test("6. historical <think> reasoning block, multi-bot streaming tool isolation, stop generation, and approval collapse", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-msg-msg-2");

    // Historical <think> in th-direct-data is collapsed by default and expands on click
    await app.press("id:bots-bot-bot-data");
    await app.waitFor("id:bots-msg-msg-data-1-reasoning-toggle");
    expect(app.shows("id:bots-msg-msg-data-1-reasoning-content")).toBe(false);
    await app.press("id:bots-msg-msg-data-1-reasoning-toggle");
    await app.waitFor("id:bots-msg-msg-data-1-reasoning-content");
    expect(app.texts().join(" ")).toContain("正在逐列校验台账 12 个关键字段与空值约束");

    // Switch back to multi-bot room -> emit parallel streams for bot-dev & bot-data
    await app.press("id:bots-thread-th-release");
    await app.waitFor("id:bots-msg-msg-2");
    await app.press("id:harness-emit-multi-bot");
    await app.waitFor("id:bots-stream-bot-dev");
    await app.waitFor("id:bots-stream-bot-data");
    await app.waitFor("id:bots-stream-bot-dev-live-trace");
    await app.waitFor("id:bots-stream-bot-data-live-trace");

    // Stop generation clears active streaming drafts in the room
    await app.waitFor("id:bots-stop-btn");
    await app.press("id:bots-stop-btn");
    await app.waitUntil(() => !app.shows("id:bots-stream-bot-dev"));
    expect(app.shows("id:bots-stream-bot-data")).toBe(false);

    // Approving inline card collapses it to compact single-line bar with 已批准
    await app.waitFor("id:approval-approve-apr-bot-1");
    await app.press("id:approval-approve-apr-bot-1");
    await app.waitFor("text:已批准");
    expect(app.shows("id:approval-approve-apr-bot-1")).toBe(false);
  });

  test("7. 1:1 direct chat hides @all, isolates queued messages per thread, and honors { botId, drawerTab } deep-link", async () => {
    const app = await open("./bots/BotsTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildBotsNetwork(),
    });
    await app.waitFor("id:bots-view");
    await app.waitFor("id:bots-thread-th-release");

    // Queue a message in th-release while streaming
    await app.press("id:harness-emit-delta");
    await app.waitFor("id:bots-stream-bot-dev");
    await app.type("id:bots-composer-input", "仅属于发布群的排队追问");
    await app.waitFor("id:bots-enqueue-btn");
    await app.press("id:bots-enqueue-btn");
    await app.waitFor("id:bots-clear-queue-btn");
    expect(app.texts()).toContain("仅属于发布群的排队追问");

    // Switch to 1:1 direct chat -> queue is isolated (not leaked) and @all is hidden
    await app.press("id:bots-bot-bot-data");
    await app.waitFor("id:bots-msg-msg-data-1");
    expect(app.shows("id:bots-clear-queue-btn")).toBe(false);
    await app.press("id:bots-mention-trigger");
    await app.waitFor("id:bots-mention-picker");
    expect(app.shows("id:bots-mention-all")).toBe(false);
    await app.keyboard.press("Escape");

    // Switch back to th-release -> queued message is still preserved and clearable
    await app.press("id:bots-thread-th-release");
    await app.waitFor("id:bots-clear-queue-btn");
    await app.press("id:bots-clear-queue-btn");
    expect(app.shows("id:bots-clear-queue-btn")).toBe(false);

    // Deep-link { botId: "bot-data", drawerTab: "settings" } lands on bot-data & opens Settings drawer
    await app.press("id:harness-deeplink-bot-drawer");
    await app.waitFor("id:bots-settings-drawer");
    await app.waitFor("id:bots-msg-msg-data-1");
    expect(app.texts()).toContain("数据台账助理 · @table-assistant");
  });
});
