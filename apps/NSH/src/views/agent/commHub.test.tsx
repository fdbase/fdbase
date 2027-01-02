/**
 * ADR-0012 Wave 2 (`p1b-nsh-ui`) Behavioral Verification Suite:
 * - WeChat-style sub-navigation (`消息 | 话题 | 联系人`)
 * - Messages list: pin/unpin (`PATCH /conversations/{id}`), folded conversations drawer,
 *   and freely unpinnable AI contact (no hardcoded privilege lock)
 * - Topics list: `#topic` creation & `/conversations/{id}/participants` add/remove
 * - Contacts directory: `internal`/`external`/`agent` CRUD, `channel_bindings` add/remove,
 *   `ai_profile_json` update, merge contacts, and 1-click start chat
 * - Thread drawer: `GET/POST /conversations/{id}/threads/{root}` with `public` vs
 *   `internal_only` (`border-dashed border-outline`), external channel wireframe glyph
 *   (blank for native), and strict zero-text-tag assertions (`[AI]`/`[外部]`/`[微信]`)
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  type CommIdentityView,
  normalizeCommConversation,
  normalizeCommMessage,
} from "../../lib/api/commApi";
import { createAgentWorkbenchStore } from "./agentState";
import {
  isInternalOnlyVisibility,
  resolveConversationAvatarVariant,
  resolveIdentityAvatarVariant,
} from "./CommAvatar";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function parseReqBody(req: { body?: unknown }): Record<string, unknown> {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body) as Record<string, unknown>; } catch { return {}; }
  }
  return req.body as Record<string, unknown>;
}

const FORBIDDEN_TAGS = ["[AI]", "[外部]", "[微信]", "[邮件]", "[飞书]", "[External]", "[WeChat]"];

describe("ADR-0012 P1b — Implicit Visual Language & Normalizers", () => {
  test("maps direct human, AI agent, group, and topic conversations to implicit avatar geometries", () => {
    expect(resolveConversationAvatarVariant(normalizeCommConversation({ id: "c1", title: "林涛", space_kind: "direct" }, "default"))).toBe("human");
    expect(resolveConversationAvatarVariant(normalizeCommConversation({ id: "c2", title: "总管", conversation_kind: "supervisor" }, "default"))).toBe("agent");
    expect(resolveConversationAvatarVariant(normalizeCommConversation({ id: "c3", title: "研发助手", bot_id: "bot-1" }, "default"))).toBe("agent");
    expect(resolveConversationAvatarVariant(normalizeCommConversation({ id: "c4", title: "产品项目组", space_kind: "group" }, "default"))).toBe("group");
    expect(resolveConversationAvatarVariant(normalizeCommConversation({ id: "c5", title: "发布协同", space_kind: "topic", topic_slug: "release" }, "default"))).toBe("topic");
    expect(resolveIdentityAvatarVariant("internal")).toBe("human");
    expect(resolveIdentityAvatarVariant("external")).toBe("human");
    expect(resolveIdentityAvatarVariant("agent")).toBe("agent");
    expect(isInternalOnlyVisibility("internal_only")).toBe(true);
    expect(isInternalOnlyVisibility("public")).toBe(false);
    expect(isInternalOnlyVisibility(undefined)).toBe(false);
  });

  test("preserves ADR-0012 conversation and message protocol/visibility wire fields", () => {
    const conv = normalizeCommConversation(
      { id: "conv-t", space_id: "s1", title: "发布协同", space_kind: "topic", topic_slug: "release", pinned: true, muted_folded: false, updated_at: "2027-01-02T01:00:00Z" },
      "s1",
    );
    expect(conv.space_kind).toBe("topic");
    expect(conv.topic_slug).toBe("release");
    expect(conv.pinned).toBe(true);
    expect(conv.muted_folded).toBe(false);

    const msg = normalizeCommMessage(
      { id: "m1", conversation_id: "conv-t", role: "user", content: "仅内部核对", protocol: "email", adapter_id: "imap-work", visibility: "internal_only", thread_root_id: "m0", created_at: "2027-01-02T01:05:00Z" },
      "conv-t",
    );
    expect(msg.protocol).toBe("email");
    expect(msg.adapter_id).toBe("imap-work");
    expect(msg.visibility).toBe("internal_only");
    expect(msg.thread_root_id).toBe("m0");
  });

  test("allows freely unpinning and re-pinning AI supervisor contact without locked privilege", async () => {
    const store = createAgentWorkbenchStore();
    store.conversations.set([
      normalizeCommConversation(
        { id: "conv-sup-1", space_id: "default", title: "总管", conversation_kind: "supervisor", pinned: true, updated_at: "2027-01-02T01:00:00Z" },
        "default",
      ),
    ]);
    expect(store.comm.isSupervisorPinned("conv-sup-1")).toBe(true);
    await store.comm.unpinSupervisor("conv-sup-1");
    expect(store.comm.isSupervisorPinned("conv-sup-1")).toBe(false);
    await store.comm.togglePinConversation("conv-sup-1");
    expect(store.comm.isSupervisorPinned("conv-sup-1")).toBe(true);
    store.dispose();
  });
});

describe("ADR-0012 P1b — NSH Communication Hub Headless E2E", () => {
  test("supports 3-tab switching, folded/pinned sync, topics & participants, contacts CRUD/bindings/merge, Thread internal_only, and zero text tags", async () => {
    const patchedConvs: Array<{ id: string; body: Record<string, unknown> }> = [];
    const postedThreadReplies: Array<Record<string, unknown>> = [];
    let addedParticipant = false;
    let removedParticipant = false;
    let mergedIdentity = false;
    let addedBinding = false;
    let addedBindingAdapterId = "";
    let deletedBinding = false;
    let updatedAiProfile = false;

    const identities: CommIdentityView[] = [
      {
        id: "idn-alice", org_id: "org-1", space_id: "default", kind: "external",
        display_name: "陈佳宁", bio: "客户方架构师", ai_profile_json: { tone: "正式简洁" },
        channel_bindings: [{
          id: "bind-1", org_id: "org-1", space_id: "default", identity_id: "idn-alice",
          protocol: "email", adapter_id: "email", external_handle: "alice@partner.example",
          display_label: "Work Mail", is_primary: true, metadata_json: {}, created_at: "2027-01-02T00:00:00Z",
        }],
        created_at: "2027-01-02T00:00:00Z", updated_at: "2027-01-02T00:00:00Z",
      },
      {
        id: "idn-dup", org_id: "org-1", space_id: "default", kind: "external",
        display_name: "陈佳宁（备用号）", bio: "重复联系人", ai_profile_json: {},
        channel_bindings: [], created_at: "2027-01-02T00:00:00Z", updated_at: "2027-01-02T00:00:00Z",
      },
      {
        id: "idn-agent", org_id: "org-1", space_id: "default", kind: "agent",
        display_name: "研发总管", bio: "空间智能协调员", ai_profile_json: { tone: "直接给结论" },
        channel_bindings: [], created_at: "2027-01-02T00:00:00Z", updated_at: "2027-01-02T00:00:00Z",
      },
    ];

    const participants = [
      {
        conversation_id: "conv-topic-1", identity_id: "idn-alice", org_id: "org-1", space_id: "default",
        member_role: "member", joined_at: "2027-01-02T00:00:00Z", display_name: "陈佳宁", identity_kind: "external",
      },
    ];

    const app = await open("./AgentTestHarness.tsx", {
      width: 1360,
      height: 880,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/conversations/*/messages*": jsonResp([
          {
            id: "msg-ext-1", conversation_id: "conv-direct-1", role: "assistant", author_name: "陈佳宁",
            content: "请确认本周发版清单", protocol: "email", adapter_id: "email", visibility: "public",
            created_at: "2027-01-02T01:49:00Z",
          },
          {
            id: "msg-native-1", conversation_id: "conv-direct-1", role: "user", author_name: "我",
            content: "已收到，正在内部核对", protocol: "native", adapter_id: "native", visibility: "public",
            created_at: "2027-01-02T01:50:00Z",
          },
          {
            id: "msg-internal-1", conversation_id: "conv-direct-1", role: "user", author_name: "我",
            content: "内部备忘：先不外发报价", protocol: "native", adapter_id: "native", visibility: "internal_only",
            created_at: "2027-01-02T01:51:00Z",
          },
        ]),
        "GET */api/v1/conversations/*/compactions": jsonResp({ compactions: [] }),
        "GET */api/v1/conversations/*/participants": jsonResp(participants),
        "POST */api/v1/conversations/*/participants": (req) => {
          addedParticipant = true;
          const body = parseReqBody(req);
          return jsonResp({
            conversation_id: "conv-topic-1", identity_id: String(body.identity_id ?? "idn-agent"),
            org_id: "org-1", space_id: "default", member_role: String(body.member_role ?? "agent"),
            joined_at: "2027-01-02T02:12:00Z", display_name: "研发总管", identity_kind: "agent",
          }, 201);
        },
        "DELETE */api/v1/conversations/*/participants/*": () => {
          removedParticipant = true;
          return { status: 204, headers: {}, body: "" };
        },
        "GET */api/v1/conversations/*/threads/*": jsonResp({
          conversation_id: "conv-direct-1",
          root_message: {
            id: "msg-ext-1", conversation_id: "conv-direct-1", role: "assistant", author_name: "陈佳宁",
            content: "请确认本周发版清单", protocol: "email", adapter_id: "email", visibility: "public",
            created_at: "2027-01-02T01:49:00Z",
          },
          replies: [], reply_count: 0, effective_ceiling: "ask",
        }),
        "POST */api/v1/conversations/*/threads/*": (req) => {
          const body = parseReqBody(req);
          postedThreadReplies.push(body);
          return jsonResp({
            message: {
              id: "msg-thread-reply-1", conversation_id: "conv-direct-1", role: "user", author_name: "我",
              content: String(body.content ?? ""), protocol: "native", adapter_id: "native",
              visibility: String(body.visibility ?? "public"), thread_root_id: "msg-ext-1",
              created_at: "2027-01-02T02:15:00Z",
            },
            effective_ceiling: "ask",
            allow_always_stripped: false,
          }, 201);
        },
        "GET */api/v1/conversations?*": jsonResp([
          { id: "conv-sup-1", space_id: "default", title: "总管", conversation_kind: "supervisor", space_kind: "direct", pinned: true, muted_folded: false, updated_at: "2027-01-02T02:00:00Z" },
          { id: "conv-direct-1", space_id: "default", title: "陈佳宁", conversation_kind: "standard", space_kind: "direct", pinned: false, muted_folded: false, updated_at: "2027-01-02T01:50:00Z" },
          { id: "conv-group-1", space_id: "default", title: "核心发布群", conversation_kind: "standard", space_kind: "group", pinned: false, muted_folded: false, updated_at: "2027-01-02T01:40:00Z" },
          { id: "conv-topic-1", space_id: "default", title: "发布协同", conversation_kind: "standard", space_kind: "topic", topic_slug: "release-sync", pinned: false, muted_folded: false, updated_at: "2027-01-02T01:30:00Z" },
          { id: "conv-folded-1", space_id: "default", title: "账单订阅通知", conversation_kind: "standard", space_kind: "direct", pinned: false, muted_folded: true, updated_at: "2027-01-02T01:10:00Z" },
        ]),
        "POST */api/v1/conversations": (req) => {
          const body = parseReqBody(req);
          return jsonResp({
            id: "conv-created-1",
            space_id: "default",
            title: String(body.title ?? "新会话"),
            conversation_kind: "standard",
            space_kind: "direct",
            pinned: false,
            muted_folded: false,
            updated_at: "2027-01-02T02:10:00Z",
          }, 201);
        },
        "PATCH */api/v1/conversations/*": (req) => {
          const url = String((req as { url?: string }).url ?? "");
          const id = url.split("/conversations/")[1]?.split("?")[0] ?? "conv-created-1";
          const body = parseReqBody(req);
          patchedConvs.push({ id, body });
          return jsonResp({
            id, space_id: "default", title: id === "conv-created-1" ? "架构评审" : "已更新会话",
            space_kind: body.space_kind ?? "direct", topic_slug: body.topic_slug ?? null,
            pinned: Boolean(body.pinned), muted_folded: Boolean(body.muted_folded),
            updated_at: "2027-01-02T02:11:00Z",
          });
        },
        "GET */api/v1/spaces/default/agent/supervisor": jsonResp({
          space_id: "default",
          conversation: { id: "conv-sup-1", space_id: "default", title: "总管", conversation_kind: "supervisor", pinned: true, updated_at: "2027-01-02T02:00:00Z" },
          active_worker_count: 0, blocked_worker_count: 0, workers: [], dot_priority: null,
        }),
        "GET */api/v1/spaces/default/agent/needs-you": jsonResp({
          space_id: "default", total_count: 0, dot_priority: null, pending_approvals: [], blocked_workers: [], waiting_workflows: [],
        }),
        "GET */api/v1/spaces/default/comm/identities*": jsonResp(identities),
        "POST */api/v1/spaces/default/comm/identities": (req) => {
          const body = parseReqBody(req);
          return jsonResp({
            id: "idn-new", org_id: "org-1", space_id: "default", kind: String(body.kind ?? "external"),
            display_name: String(body.display_name ?? "新联系人"), bio: String(body.bio ?? ""),
            ai_profile_json: {}, channel_bindings: [], created_at: "2027-01-02T02:16:00Z", updated_at: "2027-01-02T02:16:00Z",
          }, 201);
        },
        "PATCH */api/v1/spaces/default/comm/identities/*": (req) => {
          updatedAiProfile = true;
          const body = parseReqBody(req);
          return jsonResp({
            ...identities[0],
            display_name: String(body.display_name ?? identities[0].display_name),
            bio: String(body.bio ?? identities[0].bio),
            ai_profile_json: (body.ai_profile_json as Record<string, unknown>) ?? identities[0].ai_profile_json,
          });
        },
        "POST */api/v1/spaces/default/comm/identities/*/bindings": (req) => {
          addedBinding = true;
          const body = parseReqBody(req);
          addedBindingAdapterId = String(body.adapter_id ?? "");
          return jsonResp({
            id: "bind-2", org_id: "org-1", space_id: "default", identity_id: "idn-alice",
            protocol: String(body.protocol ?? "email"), adapter_id: addedBindingAdapterId || "email",
            external_handle: String(body.external_handle ?? ""), display_label: "", is_primary: false,
            metadata_json: {}, created_at: "2027-01-02T02:17:00Z",
          }, 201);
        },
        "DELETE */api/v1/spaces/default/comm/identities/*/bindings/*": () => {
          deletedBinding = true;
          return { status: 204, headers: {}, body: "" };
        },
        "POST */api/v1/spaces/default/comm/identities/*/merge": () => {
          mergedIdentity = true;
          return jsonResp({ ...identities[0], bio: "已合并联系人" });
        },
        "GET */api/v1/spaces/default/bots": jsonResp([]),
        "GET */api/v1/gateway/models": jsonResp({ models: [] }),
        "GET */api/v1/approvals*": jsonResp([]),
      },
    });

    // 1. WeChat-style sub-navigation & zero-text-tag guardrail in Messages view
    await app.waitFor("id:comm-sub-tabs");
    await app.waitFor("id:comm-tab-messages");
    await app.waitFor("id:comm-tab-topics");
    await app.waitFor("id:comm-tab-contacts");
    await app.waitFor("id:agent-thread-row-conv-direct-1");
    await app.waitFor("id:agent-thread-row-conv-group-1");
    await app.waitFor("id:agent-thread-row-conv-topic-1");

    // Folded conversation is NOT in main list, lives inside collapsible folded drawer
    expect(app.shows("id:agent-thread-row-conv-folded-1")).toBe(false);
    await app.waitFor("id:comm-folded-section-toggle");
    await app.press("id:comm-folded-section-toggle");
    await app.waitFor("id:comm-folded-row-conv-folded-1");
    await app.press("id:comm-folded-unfold-conv-folded-1");
    await app.waitUntil(() => patchedConvs.some((p) => p.id === "conv-folded-1" && p.body.muted_folded === false));

    // Pinning syncs via PATCH /conversations/{id}
    await app.press("id:agent-thread-select-conv-direct-1");
    await app.waitFor("id:agent-thread-pin-btn");
    await app.press("id:agent-thread-pin-btn");
    await app.waitUntil(() => patchedConvs.some((p) => p.id === "conv-direct-1" && p.body.pinned === true));

    // External channel glyph appears for email message, blank for native message; internal_only bubble renders
    await app.waitFor("id:agent-msg-channel-msg-ext-1");
    expect(app.shows("id:agent-msg-channel-msg-native-1")).toBe(false);
    await app.waitFor("id:agent-msg-bubble-msg-internal-1");

    // Zero forbidden bracketed text tags in rendered UI
    const allMessagesTexts = app.texts().join(" ");
    for (const tag of FORBIDDEN_TAGS) {
      expect(allMessagesTexts).not.toContain(tag);
    }

    // 2. Thread Drawer + internal_only dashed-outline guardrail
    await app.press("id:agent-msg-msg-ext-1-thread");
    await app.waitFor("id:comm-thread-drawer");
    await app.waitFor("id:comm-thread-vis-internal");
    await app.press("id:comm-thread-vis-internal");
    await app.type("id:comm-thread-input", "仅内部对齐：请研发先确认回归结果");
    await app.press("id:comm-thread-send-btn");
    await app.waitUntil(() => postedThreadReplies.length === 1);
    expect(postedThreadReplies[0].visibility).toBe("internal_only");
    await app.waitFor("id:comm-thread-reply-msg-thread-reply-1");
    await app.press("id:comm-thread-close-btn");

    // 3. Topics view: list #topics, create topic, manage participants
    await app.press("id:comm-tab-topics");
    await app.waitFor("id:comm-topics-list");
    await app.waitFor("id:comm-topic-row-conv-topic-1");
    await app.press("id:comm-topic-new-btn");
    await app.waitFor("id:comm-topic-create-dialog");
    await app.type("id:comm-topic-title-input", "架构评审");
    await app.type("id:comm-topic-slug-input", "arch-review");
    await app.press("id:comm-topic-create-submit");
    await app.waitUntil(() => patchedConvs.some((p) => p.body.space_kind === "topic" && p.body.topic_slug === "arch-review"));

    await app.press("id:comm-topic-members-conv-topic-1");
    await app.waitFor("id:comm-participants-dialog");
    await app.waitFor("id:comm-participant-add-idn-agent");
    await app.press("id:comm-participant-add-idn-agent");
    await app.waitUntil(() => addedParticipant);
    await app.press("id:comm-participant-remove-idn-alice");
    await app.waitUntil(() => removedParticipant);
    await app.press("id:comm-participants-dialog-close-x");

    // 4. Contacts view: holographic profile, AI profile save, channel binding add/remove, merge & 1-click chat
    await app.press("id:comm-tab-contacts");
    await app.waitFor("id:comm-contacts-sidebar");
    await app.waitFor("id:comm-contact-row-idn-alice");
    await app.waitFor("id:comm-contact-detail");
    const contactsText = app.texts().join(" ");
    for (const tag of FORBIDDEN_TAGS) {
      expect(contactsText).not.toContain(tag);
    }

    // Create new contact via dialog
    await app.press("id:comm-contact-new-btn");
    await app.waitFor("id:comm-contact-create-dialog");
    await app.press("id:comm-contact-kind-internal");
    await app.type("id:comm-contact-name-input", "王思源");
    await app.type("id:comm-contact-bio-input", "前端架构师");
    await app.press("id:comm-contact-create-submit");
    await app.waitFor("id:comm-contact-row-idn-new");

    // Re-select Alice to verify AI profile save, channel bindings, merge & 1-click chat
    await app.press("id:comm-contact-row-idn-alice");
    await app.waitFor("id:comm-contact-save-btn");

    // Update AI profile
    await app.press("id:comm-contact-save-btn");
    await app.waitUntil(() => updatedAiProfile);

    // Add & delete channel binding (verify neutral plugin_channel adapter_id, zero vendor hardcoding)
    await app.press("id:comm-binding-proto-plugin_channel");
    await app.type("id:comm-binding-handle-input", "partner-hook-42");
    await app.press("id:comm-binding-add-btn");
    await app.waitUntil(() => addedBinding);
    expect(addedBindingAdapterId).toBe("plugin_channel");
    await app.waitFor("id:comm-binding-row-bind-2");
    await app.press("id:comm-binding-remove-bind-2");
    await app.waitUntil(() => deletedBinding);

    // Merge duplicate contact
    await app.press("id:comm-contact-merge-open");
    await app.waitFor("id:comm-contact-merge-dialog");
    await app.press("id:comm-contact-merge-pick-idn-dup");
    await app.waitUntil(() => mergedIdentity);

    // 1-click start chat switches back to Messages tab and opens the new conversation
    await app.press("id:comm-contact-start-chat-btn");
    await app.waitFor("id:agent-chat-title");
    expect(app.shows("id:comm-contact-detail")).toBe(false);
  });
});
