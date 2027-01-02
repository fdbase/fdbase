/**
 * ADR-0008 Unit & Headless Verification Suite for NSH Native Desktop:
 * - Slice 1: Two-layer parent-child plugin hierarchy, depth <= 2, alias normalization,
 *   parent-off cascade preserving child `self_enabled`.
 * - Slice 2: Top-level AI navigation convergence (`bots`/`workflows` -> unified `agent` hub),
 *   Single-Dot 3-State priority (`needs_you` > `failed` > `unread`), collapsed settled approvals,
 *   Trust Ceiling `allow_always_stripped`, and demoted SopGraphBuilder.
 * - Slice 3: Space Super Agent, conditional Needs You aggregator, conditional Background Workers,
 *   mid-session `/switch-executor` hot-switch, `↑` after Stop recall, and `Rewind` (`回滚到此`).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  mergeSingleDotStates,
  resolveSingleDotState,
  singleDotColorClass,
} from "../../lib/agentHubTypes";
import { mergePluginStoreCatalog } from "../../lib/pluginCatalog";
import {
  isSamePluginId,
  normalizePluginAlias,
  partitionParentChildCorePlugins,
  resolveBackendPluginHierarchy,
  resolvePluginParentId,
} from "../../lib/pluginHierarchy";
import { resolveCanonicalRoute } from "../../lib/store";
import type { PluginItem } from "../../lib/types";
import { createAgentWorkbenchStore } from "./agentState";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("ADR-0008 Slice 1 — Parent-Child Plugin Hierarchy & Cascade", () => {
  test("normalizes bidirectional aliases and enforces strict depth <= 2", () => {
    expect(normalizePluginAlias("core.agent")).toBe("core.chat");
    expect(normalizePluginAlias("core.agent.bots")).toBe("core.bots");
    expect(normalizePluginAlias("core.agent.workflows")).toBe("core.workflows");
    expect(isSamePluginId("core.agent", "core.chat")).toBe(true);
    expect(isSamePluginId("core.agent.bots", "core.bots")).toBe(true);

    // Valid two-layer children
    expect(resolvePluginParentId("core.tables")).toBe("core.workspace");
    expect(resolvePluginParentId("core.bots")).toBe("core.chat");
    expect(resolvePluginParentId("core.agent.harness")).toBe("core.chat");
    // Depth > 2 (grandchild pointing to child) and self-parent are rejected
    expect(resolvePluginParentId("ext.grandchild", "core.tables")).toBeNull();
    expect(resolvePluginParentId("core.workspace", "core.workspace")).toBeNull();
  });

  test("cascades effective_enabled when parent toggles off while preserving child self_enabled", () => {
    const pluginsParentOff: PluginItem[] = [
      {
        id: "core.workspace",
        module_id: "workspace",
        name: "Workspace",
        description: "Parent",
        parent_id: null,
        self_enabled: false,
        effective_enabled: false,
        enabled: false,
      },
      {
        id: "core.tables",
        module_id: "tables",
        name: "Tables",
        description: "Child",
        parent_id: "core.workspace",
        self_enabled: true,
        effective_enabled: false,
        enabled: false,
      },
      {
        id: "core.calendar",
        module_id: "calendar",
        name: "Calendar",
        description: "Child",
        parent_id: "core.workspace",
        self_enabled: false,
        effective_enabled: false,
        enabled: false,
      },
    ];

    const tablesOff = resolveBackendPluginHierarchy(pluginsParentOff[1], pluginsParentOff);
    expect(tablesOff.parentId).toBe("core.workspace");
    expect(tablesOff.selfEnabled).toBe(true);
    expect(tablesOff.effectiveEnabled).toBe(false);
    expect(tablesOff.inheritedDisabled).toBe(true);

    // Toggle parent back on -> child with self_enabled=true restores, child with self_enabled=false stays off
    const pluginsParentOn = pluginsParentOff.map((p) =>
      p.id === "core.workspace"
        ? { ...p, self_enabled: true, effective_enabled: true, enabled: true }
        : { ...p, effective_enabled: undefined },
    );
    const tablesRestored = resolveBackendPluginHierarchy(pluginsParentOn[1], pluginsParentOn);
    const calendarRestored = resolveBackendPluginHierarchy(pluginsParentOn[2], pluginsParentOn);
    expect(tablesRestored.effectiveEnabled).toBe(true);
    expect(tablesRestored.inheritedDisabled).toBe(false);
    expect(calendarRestored.selfEnabled).toBe(false);
    expect(calendarRestored.effectiveEnabled).toBe(false);
  });

  test("groups core plugins under core.chat and core.workspace containers", () => {
    const storeItems = mergePluginStoreCatalog({
      backendPlugins: [
        {
          id: "core.agent.harness",
          module_id: "harness",
          name: "Local Compute Harness",
          description: "Local compute nodes",
          parent_id: "core.chat",
          self_enabled: true,
          effective_enabled: true,
          enabled: true,
        },
      ],
      extensionCatalog: [],
      locale: "zh-CN",
    });

    const { groups } = partitionParentChildCorePlugins(storeItems.filter((i) => i.kind === "core"));
    expect(groups.length).toBe(2);
    const agentGroup = groups.find((g) => g.parent.id === "core.chat");
    const wsGroup = groups.find((g) => g.parent.id === "core.workspace");
    expect(agentGroup?.children.map((c) => c.id)).toContain("core.bots");
    expect(agentGroup?.children.map((c) => c.id)).toContain("core.workflows");
    expect(agentGroup?.children.map((c) => c.id)).toContain("core.agent.harness");
    expect(wsGroup?.children.map((c) => c.id)).toContain("core.tables");
    expect(wsGroup?.children.map((c) => c.id)).toContain("core.meetings");
    expect(wsGroup?.children.map((c) => c.id)).toContain("core.calendar");
  });

  test("renders uniform parent cards and recursive child cards inside parent detail view when parent is uninstalled (headless)", async () => {
    const app = await open("../settings/PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 900,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/plugins*": jsonResp({
          plugins: [
            {
              id: "core.chat",
              module_id: "chat",
              name: "AI Agent Hub",
              description: "Hub",
              parent_id: null,
              self_enabled: true,
              effective_enabled: true,
              enabled: true,
            },
            {
              id: "core.workspace",
              module_id: "workspace",
              name: "Workspace",
              description: "WS",
              parent_id: null,
              self_enabled: false,
              effective_enabled: false,
              enabled: false,
            },
            {
              id: "core.tables",
              module_id: "tables",
              name: "Tables",
              description: "Tables",
              parent_id: "core.workspace",
              self_enabled: true,
              effective_enabled: false,
              enabled: false,
            },
          ],
        }),
        "GET */api/v1/extensions/catalog*": jsonResp({ items: [] }),
      },
    });

    await app.waitFor("id:plugins-tab-core");
    await app.press("id:plugins-tab-core");
    await app.waitFor("id:plugins-unified-grid");
    await app.waitFor("id:plugin-card-core.chat");
    await app.waitFor("id:plugin-card-core.workspace");
    // Child plugins are housed inside their parent detail page, not duplicated as bespoke accordions
    expect(app.shows("id:plugin-card-core.tables")).toBe(false);

    // Open uninstalled parent -> recursive child plugin cards show inherited-off state
    await app.press("id:plugin-card-open-core.workspace");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-children");
    await app.waitFor("id:plugin-card-core.tables");
    expect(app.texts()).toContain("随父插件卸载");

    // Clicking the child card opens an identical detail view with parent breadcrumb & config guard
    await app.press("id:plugin-card-open-core.tables");
    await app.waitFor("id:plugin-detail-breadcrumb-parent");
    await app.waitFor("id:plugin-detail-open-parent-btn");
  });
});

describe("ADR-0008 Slice 2 & 3 — Unified AI Hub Convergence & §5 Constitution", () => {
  test("converges legacy bots and workflows routes into unified agent sub-modes", () => {
    expect(resolveCanonicalRoute("bots", { botId: "b-1" })).toEqual({
      route: "agent",
      params: { botId: "b-1", agentSubMode: "bots" },
    });
    expect(resolveCanonicalRoute("workflows", { workflowId: "wf-1" })).toEqual({
      route: "agent",
      params: { workflowId: "wf-1", agentSubMode: "workflows" },
    });
  });

  test("enforces Single-Dot 3-State priority: needs_you > failed > unread > null", () => {
    expect(
      resolveSingleDotState({ needs_approval: true, failed: true, unread: true }),
    ).toBe("needs_you");
    expect(resolveSingleDotState({ failed: true, unread: true })).toBe("failed");
    expect(resolveSingleDotState({ unread: true })).toBe("unread");
    expect(resolveSingleDotState({})).toBeNull();
    expect(singleDotColorClass("needs_you")).toBe("bg-warning");
    expect(singleDotColorClass("failed")).toBe("bg-dot-failed");
    expect(singleDotColorClass("unread")).toBe("bg-foreground");
    expect(mergeSingleDotStates(["unread", "failed", "needs_you"])).toBe("needs_you");
    expect(mergeSingleDotStates(["unread", "failed"])).toBe("failed");
    expect(mergeSingleDotStates([null, "unread"])).toBe("unread");
  });

  test("supports Stop prompt recall (↑ after Stop) and local Rewind prefill", async () => {
    const store = createAgentWorkbenchStore();
    store.activeConversationId.set("conv-adr8-1");
    store.messages.set([
      {
        id: "m-u1",
        conversation_id: "conv-adr8-1",
        role: "user",
        content: "First question to recall",
        created_at: "2027-01-02T00:00:00Z",
      },
      {
        id: "m-a1",
        conversation_id: "conv-adr8-1",
        role: "assistant",
        content: "First answer",
        created_at: "2027-01-02T00:00:01Z",
      },
      {
        id: "m-u2",
        conversation_id: "conv-adr8-1",
        role: "user",
        content: "Interrupted prompt",
        created_at: "2027-01-02T00:00:02Z",
      },
    ]);

    // 1. Record & consume ↑-after-Stop recall
    store.hub.recordStoppedPrompt();
    expect(store.hub.consumeRecalledAfterStop()).toBe("Interrupted prompt");
    expect(store.hub.consumeRecalledAfterStop()).toBeNull();

    // 2. Rewind to m-u1 truncates m-u1..m-u2 and prefills composer with recalled content
    const recalled = await store.hub.rewindToMessage("m-u1");
    expect(recalled).toBe("First question to recall");
    expect(store.messages().length).toBe(0);
    expect(store.hub.composerPrefillRequest()?.text).toBe("First question to recall");

    store.dispose();
  });

  test("renders Super Agent, conditional Needs You, and Background Workers in AgentWorkbenchView (headless)", async () => {
    let rewindCalled = false;
    let switchCalled = false;
    const app = await open("./AgentTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/conversations?*": jsonResp({
          conversations: [
            {
              id: "conv-sup-1",
              space_id: "default",
              title: "总管",
              conversation_kind: "supervisor",
              updated_at: "2027-01-02T01:00:00Z",
            },
            {
              id: "conv-wrk-1",
              space_id: "default",
              title: "修复鉴权 Bug",
              conversation_kind: "worker",
              parent_conversation_id: "conv-sup-1",
              worker_status: "blocked",
              attention_dot: "needs_you",
              updated_at: "2027-01-02T01:01:00Z",
            },
            {
              id: "conv-std-1",
              space_id: "default",
              title: "润色发布邮件",
              conversation_kind: "standard",
              updated_at: "2027-01-02T01:02:00Z",
            },
          ],
        }),
        "GET */api/v1/spaces/default/agent/supervisor": jsonResp({
          space_id: "default",
          conversation: {
            id: "conv-sup-1",
            space_id: "default",
            title: "总管",
            conversation_kind: "supervisor",
            updated_at: "2027-01-02T01:00:00Z",
          },
          active_worker_count: 1,
          blocked_worker_count: 1,
          workers: [
            {
              conversation: {
                id: "conv-wrk-1",
                space_id: "default",
                title: "修复鉴权 Bug",
                conversation_kind: "worker",
                worker_status: "blocked",
                updated_at: "2027-01-02T01:01:00Z",
              },
              parent_conversation_id: "conv-sup-1",
              status: "blocked",
              blocked_reason: "等待写文件审批",
              dot_priority: "needs_you",
            },
          ],
          dot_priority: "needs_you",
        }),
        "GET */api/v1/spaces/default/agent/needs-you": jsonResp({
          space_id: "default",
          total_count: 1,
          dot_priority: "needs_you",
          pending_approvals: [],
          blocked_workers: [
            {
              conversation: {
                id: "conv-wrk-1",
                space_id: "default",
                title: "修复鉴权 Bug",
                conversation_kind: "worker",
                worker_status: "blocked",
                updated_at: "2027-01-02T01:01:00Z",
              },
              parent_conversation_id: "conv-sup-1",
              status: "blocked",
              blocked_reason: "等待写文件审批",
              dot_priority: "needs_you",
            },
          ],
          waiting_workflows: [],
        }),
        "GET */api/v1/conversations/conv-wrk-1/messages": jsonResp([
          {
            id: "msg-u-100",
            conversation_id: "conv-wrk-1",
            role: "user",
            content: "请帮我检查鉴权逻辑",
            created_at: "2027-01-02T01:01:10Z",
          },
        ]),
        "GET */api/v1/conversations/conv-sup-1/messages": jsonResp([]),
        "GET */api/v1/conversations/conv-std-1/messages": jsonResp([]),
        "GET */api/v1/conversations/conv-wrk-1/compactions": jsonResp({ compactions: [] }),
        "GET */api/v1/conversations/conv-sup-1/compactions": jsonResp({ compactions: [] }),
        "GET */api/v1/conversations/conv-std-1/compactions": jsonResp({ compactions: [] }),
        "GET */api/v1/spaces/default/bots": jsonResp([]),
        "GET */api/v1/gateway/models": jsonResp({
          models: [
            {
              id: "gpt-5",
              display_name: "GPT-5",
              provider_id: "prov-1",
              provider_name: "OpenAI",
              context_window: 200000,
              is_default: true,
              capabilities: { thinking: true, tool_use: true },
            },
            {
              id: "claude-sonnet",
              display_name: "Claude Sonnet",
              provider_id: "prov-2",
              provider_name: "Anthropic",
              context_window: 200000,
              is_default: false,
              capabilities: { thinking: true, tool_use: true },
            },
          ],
        }),
        "GET */api/v1/approvals*": jsonResp([]),
        "POST */api/v1/spaces/default/chat/conversations/conv-wrk-1/switch-executor": () => {
          switchCalled = true;
          return jsonResp({
            conversation: {
              id: "conv-wrk-1",
              space_id: "default",
              title: "修复鉴权 Bug",
              updated_at: "2027-01-02T01:02:00Z",
            },
            active_executor: { engine: "zeroclaw", model: "claude-sonnet" },
            handoff_recap: {
              summary_markdown: "前情摘要",
              recent_user_lines: ["请帮我检查鉴权逻辑"],
              open_task_anchors: [],
              space_memory_pointer: "fdb://default/memory",
              byte_len: 12,
            },
            handoff_message_id: "handoff-1",
          });
        },
        "POST */api/v1/spaces/default/chat/conversations/conv-wrk-1/rewind": () => {
          rewindCalled = true;
          return jsonResp({
            conversation_id: "conv-wrk-1",
            target_message_id: "msg-u-100",
            recalled_content: "请帮我检查鉴权逻辑",
            restored_draft: "请帮我检查鉴权逻辑",
            rewound_message_ids: ["msg-u-100"],
            rewound_count: 1,
            remaining_message_count: 0,
          });
        },
      },
    });

    // Super Agent & active worker live cleanly in the WeChat message list; Needs You lights a single amber dot on the bottom rail bell
    await app.waitFor("id:comm-nav-rail");
    await app.waitFor("id:agent-thread-row-conv-sup-1");
    await app.waitFor("id:agent-thread-row-conv-wrk-1");
    await app.waitFor("id:comm-rail-needs-you");
    await app.waitFor("id:comm-rail-needs-you-dot");

    // Click Needs You rail icon -> opens unified NeedsYouPanel with blocked worker
    await app.press("id:comm-rail-needs-you");
    await app.waitFor("id:agent-needs-you-panel");
    await app.waitFor("id:needs-you-worker-conv-wrk-1");

    // Click Open & Reply -> enters isomorphic worker conversation directly
    await app.press("id:needs-you-open-worker-conv-wrk-1");
    await app.waitFor("id:agent-msg-msg-u-100");

    // Open Single Executor Chip and hot-switch model mid-session
    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:agent-executor-mode-section");
    await app.press("id:agent-model-opt-claude-sonnet");
    await app.waitUntil(() => switchCalled);
    expect(switchCalled).toBe(true);

    // Trigger message hover Rewind
    await app.press("id:agent-msg-msg-u-100-rewind");
    await app.waitUntil(() => rewindCalled);
    expect(rewindCalled).toBe(true);
  });
});
