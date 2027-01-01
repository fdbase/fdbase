/**
 * Comprehensive unit + headless GPUI tests for NSH Desktop ZCode 100x Craft Refinements:
 * 1. `ReasoningBlock` ZCode rhythm: default-collapsed streaming capsule (`<= 32px`), bounded tail
 *    queue (`maxPending = 2`), drift `> 250ms` jump to latest excerpt, manual expand preservation,
 *    and `!windowActive()` pause.
 * 2. Turn-level 「已工作 Ns」 process rollup (`<Collapsible revealSpring>`) + session-scoped
 *    200-entry bounded LRU expand store (recency refresh, eviction, scope reset & clear).
 * 3. `SelectionReferenceChip` add / dedup / multi-quote / remove / submit prepend / failure
 *    rollback (both `ZCodeComposer` and `createAgentWorkbenchStore` stream failure).
 * 4. Streaming `Enter` 排队 / `⌘Enter` 插队 micro-hint inside `ZCodeComposer` (`zh-CN` & `en`).
 */
import { describe, expect, open, test } from "nsh/test";
import { apiClient } from "../../lib/api";
import { setNativeBridgeForTest } from "../../lib/native";
import { createAgentWorkbenchStore } from "./agentState";
import {
  appendSelectionReference,
  createSelectionReferenceItem,
  extractSelectionOrPassageText,
  formatSelectionReferencesPrefix,
  prependSelectionReferences,
  removeSelectionReference,
} from "./SelectionReferenceChip";
import {
  computeTurnProcessRollup,
  createBoundedExpandStateStore,
  createBoundedSummaryScroller,
  createInitialReasoningCollapseState,
  DEFAULT_EXPAND_STATE_LRU_CAP,
  formatTurnWorkedDuration,
  reduceReasoningCollapseState,
  type UnifiedToolStep,
} from "./zcodeChatModel";

describe("ZCode Craft pure state machines & models", () => {
  test("ReasoningBlock collapse state defaults collapsed during streaming and preserves manual toggle", () => {
    const s0 = createInitialReasoningCollapseState(true);
    expect(s0.expanded).toBe(false);
    expect(s0.userToggled).toBe(false);

    // Manual expand while streaming stays open when streaming finishes (never auto-collapses).
    const s1 = reduceReasoningCollapseState(s0, { type: "toggle" });
    expect(s1.expanded).toBe(true);
    expect(s1.userToggled).toBe(true);
    const s2 = reduceReasoningCollapseState(s1, { type: "sync_streaming", streaming: false });
    expect(s2.expanded).toBe(true);

    // Manual collapse while streaming also stays collapsed.
    const s3 = reduceReasoningCollapseState(s2, { type: "toggle" });
    expect(s3.expanded).toBe(false);
    const s4 = reduceReasoningCollapseState(s3, { type: "sync_streaming", streaming: true });
    expect(s4.expanded).toBe(false);
  });

  test("Bounded tail queue enforces maxPending = 2 and jumps straight to latest on drift > 250ms", async () => {
    const seen: string[] = [];
    let clockMs = 1000;
    const scroller = createBoundedSummaryScroller<string>((item) => seen.push(item), {
      stepIntervalMs: 15,
      maxPending: 2,
      driftThresholdMs: 250,
      now: () => clockMs,
    });

    // First item displays immediately; pushing 4 more keeps only the latest 2 pending ("D", "E").
    scroller.push("A");
    scroller.push("B");
    scroller.push("C");
    scroller.push("D");
    scroller.push("E");
    expect(seen).toEqual(["A"]);

    // Advance virtual clock by > stepIntervalMs + 250ms before timer fires -> drift jump directly to "E"
    clockMs += 400;
    await new Promise((r) => setTimeout(r, 35));
    expect(seen).toEqual(["A", "E"]);
    scroller.dispose();

    // Without drift, bounded queue plays the 2 retained pending items sequentially ("D", then "E")
    const normalSeen: string[] = [];
    let normalClock = 2000;
    const normalScroller = createBoundedSummaryScroller<string>(
      (item) => normalSeen.push(item),
      {
        stepIntervalMs: 12,
        maxPending: 2,
        driftThresholdMs: 250,
        now: () => normalClock,
      },
    );
    normalScroller.push("A");
    normalScroller.push("B");
    normalScroller.push("C");
    normalScroller.push("D");
    normalScroller.push("E");
    normalClock += 15;
    await new Promise((r) => setTimeout(r, 25));
    normalClock += 15;
    await new Promise((r) => setTimeout(r, 25));
    expect(normalSeen).toEqual(["A", "D", "E"]);
    normalScroller.dispose();
  });

  test("Bounded LRU expand store caps at 200 entries, refreshes recency on get, and resets on scope change", () => {
    expect(DEFAULT_EXPAND_STATE_LRU_CAP).toBe(200);
    const store = createBoundedExpandStateStore();

    for (let i = 0; i < 200; i += 1) {
      store.set(`k-${i}`, i % 2 === 0);
    }
    expect(store.size()).toBe(200);

    // Touch k-0 so it moves to MRU; k-1 becomes the oldest entry to evict next.
    expect(store.get("k-0")).toBe(true);
    store.set("k-200", true);
    expect(store.size()).toBe(200);
    expect(store.has("k-0")).toBe(true);
    expect(store.has("k-1")).toBe(false);
    expect(store.has("k-200")).toBe(true);

    // Scope switch clears all prior conversation entries cleanly
    store.resetForScope("conv-1");
    expect(store.size()).toBe(200);
    store.resetForScope("conv-2");
    expect(store.size()).toBe(0);
  });

  test("computeTurnProcessRollup rolls up completed turns with reasoning and/or multiple tool groups", () => {
    const multiGroupSteps: UnifiedToolStep[] = [
      { id: "s1", name: "read_file", status: "completed", durationMs: 250 },
      { id: "s2", name: "core.workspace.search", status: "completed", durationMs: 150 },
      { id: "s3", name: "edit_file", status: "completed", durationMs: 600 },
    ];

    const streamingRollup = computeTurnProcessRollup({
      streaming: true,
      steps: multiGroupSteps,
      hasReasoning: true,
      reasoningElapsedMs: 1200,
    });
    expect(streamingRollup.shouldRollup).toBe(false);

    const completedRollup = computeTurnProcessRollup({
      streaming: false,
      steps: multiGroupSteps,
      hasReasoning: true,
      reasoningElapsedMs: 1200,
      hasFinalProse: true,
    });
    expect(completedRollup.shouldRollup).toBe(true);
    expect(completedRollup.totalDurationMs).toBe(2200);
    expect(completedRollup.formattedDuration).toBe("2.2s");
    expect(completedRollup.blockCount).toBe(2);
    expect(completedRollup.hasError).toBe(false);

    expect(formatTurnWorkedDuration(14500)).toBe("15s");
    expect(formatTurnWorkedDuration(75000)).toBe("1m 15s");
  });

  test("SelectionReferenceChip helpers capture selection/passage, dedup, remove, and format structured quote prefix", () => {
    const fromSel = extractSelectionOrPassageText({
      selectedText: "  selected key phrase  ",
      content: "Full assistant answer body.",
    });
    expect(fromSel?.fromSelection).toBe(true);
    expect(fromSel?.excerpt).toBe("selected key phrase");

    const fromPassage = extractSelectionOrPassageText({
      selectedText: "",
      content: "```tool_trace\n[{}]\n```\nFirst concise passage sentence.\n\nSecond paragraph.",
    });
    expect(fromPassage?.fromSelection).toBe(false);
    expect(fromPassage?.excerpt).toBe("First concise passage sentence.");

    const ref1 = createSelectionReferenceItem({
      id: "r1",
      messageId: "m1",
      senderLabel: "Claude",
      content: "Alpha paragraph",
      selectedText: "Alpha quote",
    })!;
    const refDup = createSelectionReferenceItem({
      id: "r1-dup",
      messageId: "m1",
      senderLabel: "Claude",
      content: "Alpha paragraph",
      selectedText: "  alpha   quote ",
    })!;
    const ref2 = createSelectionReferenceItem({
      id: "r2",
      messageId: "m2",
      senderLabel: "Claude",
      content: "Beta line 1\nBeta line 2",
      selectedText: "Beta line 1\nBeta line 2",
    })!;

    const a1 = appendSelectionReference([], ref1);
    expect(a1.added).toBe(true);
    const aDup = appendSelectionReference(a1.list, refDup);
    expect(aDup.added).toBe(false);
    expect(aDup.list.length).toBe(1);
    const a2 = appendSelectionReference(aDup.list, ref2);
    expect(a2.added).toBe(true);
    expect(a2.list.length).toBe(2);

    const formatted = formatSelectionReferencesPrefix(a2.list, "引用");
    expect(formatted).toContain("> [引用 · Claude] Alpha quote");
    expect(formatted).toContain("> [引用 · Claude] Beta line 1\n> Beta line 2");

    const outgoing = prependSelectionReferences(a2.list, "请解释原因", "引用");
    expect(outgoing.endsWith("\n\n请解释原因")).toBe(true);

    const removed = removeSelectionReference(a2.list, "r1");
    expect(removed.map((r) => r.id)).toEqual(["r2"]);
  });

  test("AgentWorkbenchStore prepends selectionReferences on send and restores them when local runStart fails", async () => {
    let sentPrompt = "";
    setNativeBridgeForTest({
      onEvent: () => () => {},
      runStart: async (req) => {
        sentPrompt = req.prompt;
        throw new Error("engine_start_boom");
      },
    });

    const store = createAgentWorkbenchStore();
    store.conversations.set([
      {
        id: "conv-fail-1",
        space_id: "default",
        title: "Craft Fail Test",
        updated_at: "2026-04-05T10:00:00Z",
      },
    ]);
    store.activeConversationId.set("conv-fail-1");
    store.selectedEngineId.set("harness:claude");

    const ref = createSelectionReferenceItem({
      id: "ref-rollback-1",
      messageId: "m-prev",
      senderLabel: "Claude",
      content: "Important architectural detail",
      selectedText: "Important architectural detail",
    })!;
    expect(store.addSelectionReference(ref)).toBe(true);
    expect(store.addSelectionReference(ref)).toBe(false);
    expect(store.selectionReferences().length).toBe(1);

    await store.sendPrompt("Why does this happen?");
    expect(sentPrompt).toContain("Important architectural detail");
    expect(sentPrompt).toContain("Why does this happen?");
    // Because runStart failed, selectionReferences MUST be restored cleanly!
    expect(store.selectionReferences().map((r) => r.id)).toEqual(["ref-rollback-1"]);

    // Switching conversation clears selectionReferences
    await store.selectConversation("conv-other");
    expect(store.selectionReferences()).toEqual([]);
    store.dispose();
  });

  test("AgentWorkbenchStore restores selectionReferences on server SSE error event and non-terminal EOF without partial output", async () => {
    const origStreamChat = apiClient.streamChat.bind(apiClient);
    let mode: "sse_error" | "eof" = "sse_error";
    apiClient.streamChat = async (_convId, _body, onEvent) => {
      if (mode === "sse_error") {
        onEvent({ type: "error", message: "upstream 503", code: "upstream_error" });
      }
      // "eof" resolves without emitting any output or terminal event
    };

    try {
      const store = createAgentWorkbenchStore();
      store.conversations.set([
        {
          id: "conv-sse-fail",
          space_id: "default",
          title: "SSE Rollback Test",
          updated_at: "2026-04-05T10:00:00Z",
        },
      ]);
      store.activeConversationId.set("conv-sse-fail");
      store.selectedEngineId.set("space:default");

      const ref = createSelectionReferenceItem({
        id: "ref-sse-1",
        messageId: "m-sse",
        senderLabel: "Claude",
        content: "Quoted server context",
        selectedText: "Quoted server context",
      })!;

      // Case 1: SSE { type: "error" } with no partial output restores chips
      mode = "sse_error";
      expect(store.addSelectionReference(ref)).toBe(true);
      await store.sendPrompt("Follow up on SSE error");
      expect(store.selectionReferences().map((r) => r.id)).toEqual(["ref-sse-1"]);

      // Case 2: Non-terminal EOF with no partial output restores chips
      mode = "eof";
      await store.sendPrompt("Follow up on SSE EOF");
      expect(store.selectionReferences().map((r) => r.id)).toEqual(["ref-sse-1"]);

      store.dispose();
    } finally {
      apiClient.streamChat = origStreamChat;
    }
  });
});

describe("ZCode Craft headless GPUI component integration", () => {
  test("zh-CN: ReasoningBlock collapsed capsule + manual expand preservation + !windowActive pause + Turn rollup + Quote follow-up + failure rollback + streaming hint", async () => {
    const app = await open("./ZCodeCraftTestHarness.tsx", {
      width: 1200,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:craft-harness");

    // 1. ReasoningBlock starts collapsed while streaming, showing live tail excerpt capsule
    await app.waitFor("id:solo-reasoning-toggle");
    expect(app.shows("id:solo-reasoning-content")).toBe(false);
    await app.waitFor("id:solo-reasoning-preview");
    expect(app.texts().join(" ")).toContain("Initial reasoning step A");

    // Blur window -> live tail updates pause while unfocused
    await app.press("id:ctrl-window-blur");
    await app.press("id:ctrl-reasoning-next");
    expect(app.texts().join(" ")).toContain("Initial reasoning step A");
    expect(app.texts().join(" ")).not.toContain("Latest bounded tail line");

    // Refocus window -> live tail reconciles to latest excerpt
    await app.press("id:ctrl-window-focus");
    await app.waitUntil(() => app.texts().join(" ").includes("Latest bounded tail line"));

    // User manually expands while streaming -> stays expanded even after streaming finishes!
    await app.press("id:solo-reasoning-toggle");
    await app.waitFor("id:solo-reasoning-content");
    await app.press("id:ctrl-reasoning-finish");
    await app.waitUntil(() => app.texts().join(" ").includes("已思考 1.8s"));
    expect(app.shows("id:solo-reasoning-content")).toBe(true);

    // 2. Completed turn with reasoning + multiple tool groups rolls up into 「已工作 Ns」
    await app.waitFor("id:rollup-turn-work-toggle");
    expect(app.shows("id:rollup-turn-work-content")).toBe(false);
    expect(app.texts().join(" ")).toContain("已工作 2.0s · 3 步");

    await app.press("id:rollup-turn-work-toggle");
    await app.waitFor("id:rollup-turn-work-content");
    await app.waitFor("id:rollup-group-toggle");

    // 2b. Live -> completed turn rollup transition preserves manual ReasoningBlock expand
    await app.waitFor("id:live-turn-reasoning-toggle");
    expect(app.shows("id:live-turn-reasoning-content")).toBe(false);
    await app.press("id:live-turn-reasoning-toggle");
    await app.waitFor("id:live-turn-reasoning-content");
    await app.press("id:ctrl-finish-live-turn");
    await app.waitFor("id:live-turn-turn-work-toggle");
    // BOTH outer rollup and inner ReasoningBlock stay open after remounting inside rollup!
    await app.waitFor("id:live-turn-turn-work-content");
    await app.waitFor("id:live-turn-reasoning-content");
    expect(app.texts().join(" ")).toContain("Live turn reasoning that user manually expands.");

    // 3. Assistant 「引用追问」 captures passage excerpt & selected text into deduped removable chips
    await app.waitFor("id:agent-msg-msg-craft-asst-1-quote-followup");
    await app.press("id:agent-msg-msg-craft-asst-1-quote-followup");
    await app.waitFor("id:craft-sel-ref-strip");
    expect(app.texts().join(" ")).toContain("GPUI native Collapsible");

    // Clicking again with same passage dedups (no clear-all button for single chip)
    await app.press("id:agent-msg-msg-craft-asst-1-quote-followup");
    expect(app.shows("id:craft-sel-ref-clear-all")).toBe(false);

    // Adding a second quote from selection creates a second pill + clear-all action
    await app.press("id:ctrl-set-selection");
    await app.press("id:agent-msg-msg-craft-asst-1-quote-followup");
    await app.waitFor("id:craft-sel-ref-clear-all");
    expect(app.texts().join(" ")).toContain("selected exact phrase from GPUI");

    // Simulate send failure -> composer restores BOTH text and SelectionReferenceChip strip!
    await app.press("id:ctrl-toggle-fail-send");
    await app.type("id:craft-composer-input", "请详细解释这两点");
    await app.press("id:craft-send-btn");
    await app.waitFor("id:craft-sel-ref-strip");
    expect(app.texts().join(" ")).toContain("selected exact phrase from GPUI");

    // Succeed send -> prepends structured quote context and clears chips
    await app.press("id:ctrl-toggle-fail-send");
    await app.press("id:craft-send-btn");
    await app.waitUntil(() => !app.shows("id:craft-sel-ref-strip"));
    const sentLog = app.texts().join(" ");
    expect(sentLog).toContain("[引用 · Claude]");
    expect(sentLog).toContain("selected exact phrase from GPUI");
    expect(sentLog).toContain("请详细解释这两点");

    // 4. Streaming micro-hint inside ZCodeComposer (zh-CN)
    expect(app.shows("id:craft-stream-shortcut-hint")).toBe(false);
    await app.press("id:ctrl-toggle-stream");
    await app.waitFor("id:craft-stream-shortcut-hint");
    expect(app.texts().join(" ")).toContain("Enter 排队 · ⌘Enter 插队");

    // Disable steer -> falls back cleanly to Enter 排队
    await app.press("id:ctrl-toggle-steer");
    await app.waitUntil(() => app.texts().includes("Enter 排队"));
  });

  test("en-US: renders English i18n labels for Turn rollup, Quote follow-up, and streaming queue/steer micro-hint", async () => {
    const app = await open("./ZCodeCraftTestHarness.tsx", {
      width: 1200,
      height: 860,
      locale: "en-US",
    });
    await app.waitFor("id:craft-harness");

    await app.waitFor("id:rollup-turn-work-toggle");
    expect(app.texts().join(" ")).toContain("Worked for 2.0s · 3 steps");
    expect(app.texts().join(" ")).toContain("Quote follow-up");

    // SelectionReferenceChip-only submit (empty input text) is enabled and sends structured quote
    await app.press("id:ctrl-set-selection");
    await app.press("id:agent-msg-msg-craft-asst-1-quote-followup");
    await app.waitFor("id:craft-sel-ref-strip");
    expect(app.enabled("id:craft-send-btn")).toBe(true);
    await app.press("id:craft-send-btn");
    await app.waitUntil(() => !app.shows("id:craft-sel-ref-strip"));
    expect(app.texts().join(" ")).toContain("sent:> [Quote · Claude] selected exact phrase from GPUI");

    await app.press("id:ctrl-toggle-stream");
    await app.waitFor("id:craft-stream-shortcut-hint");
    expect(app.texts().join(" ")).toContain("Enter queue · ⌘Enter steer");
  });
});
