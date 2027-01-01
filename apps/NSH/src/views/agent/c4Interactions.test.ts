import { describe, expect, test } from "nsh/test";
import {
  APPROVAL_PAYLOAD_MAX_BYTES,
  classifyClipboardPaste,
  collapseAdjacentSettledApprovals,
  ComposerDraftStore,
  createDoubleEscController,
  createSeenMotionGate,
  formatApprovalPayloadWithRedaction,
  formatSettledOutcomeLabel,
  PEER_MESSAGE_ENTER_MS,
  REDACTION_MASK,
  reduceStreamingExitState,
  SELF_MESSAGE_ENTER_MS,
  truncateApprovalPayload,
} from "./zcodeChatModel";

describe("C4 NSH chat motion gating, approval redaction/folding and double-Esc", () => {
  test("redacts sensitive keys to •••• and truncates payloads over 64 KiB", () => {
    const preview = formatApprovalPayloadWithRedaction({
      api_key: "sk-secret-value",
      authorization: "Bearer tok-999",
      password: "pw-123",
      cookie: "session=xyz",
      ok: "keep-me",
    });
    expect(preview).not.toBeNull();
    expect(preview?.text).toContain(REDACTION_MASK);
    expect(preview?.text).not.toContain("sk-secret-value");
    expect(preview?.text).not.toContain("tok-999");
    expect(preview?.text).not.toContain("pw-123");
    expect(preview?.text).not.toContain("session=xyz");
    expect(preview?.text).toContain("keep-me");

    const huge = `${"x".repeat(128)}\n`.repeat(600);
    const truncated = truncateApprovalPayload(huge, APPROVAL_PAYLOAD_MAX_BYTES);
    expect(truncated.truncated).toBe(true);
    expect(truncated.omittedBytes).toBeGreaterThan(0);
    expect(truncated.omittedLines).toBeGreaterThan(0);
    expect(truncated.text).toContain("64 KiB");
  });

  test("collapses 2+ adjacent settled approvals and omits allow_once status word", () => {
    expect(formatSettledOutcomeLabel("allow_once")).toBeNull();
    expect(formatSettledOutcomeLabel("failed")).toBe("失败");

    const collapsed = collapseAdjacentSettledApprovals([
      { id: "1", title: "写入文件 1", outcome: "allow_once" },
      { id: "2", title: "写入文件 2", outcome: "allow_once" },
      { id: "3", title: "执行命令 3", outcome: "failed" },
    ]);
    expect(collapsed.length).toBe(1);
    expect(collapsed[0].kind).toBe("group");
    if (collapsed[0].kind === "group") {
      expect(collapsed[0].headline).toBe("已执行 3 项审批操作");
      expect(collapsed[0].summaryOutcome).toBe("failed");
      expect(collapsed[0].summaryStatusLabel).toBe("失败");
    }
  });

  test("gates seen message animations asymmetrically (220ms peer / 360ms self) and 360ms stream exit", () => {
    const gate = createSeenMotionGate();
    gate.seed(["hist-1"]);
    expect(gate.resolve({ id: "hist-1", isUser: false, isAtBottom: true }).animate).toBe(false);

    const peer = gate.resolve({ id: "msg-2", isUser: false, isAtBottom: true });
    expect(peer.animate).toBe(true);
    expect(peer.durationMs).toBe(PEER_MESSAGE_ENTER_MS);

    const peerAway = gate.resolve({ id: "msg-3", isUser: false, isAtBottom: false });
    expect(peerAway.animate).toBe(false);

    const self = gate.resolve({ id: "msg-4", isUser: true, isAtBottom: false });
    expect(self.animate).toBe(true);
    expect(self.durationMs).toBe(SELF_MESSAGE_ENTER_MS);

    // 360ms streaming exit collapse state machine
    let exitState = { visible: false, exiting: false };
    exitState = reduceStreamingExitState(exitState, { type: "stream_change", active: true });
    expect(exitState).toEqual({ visible: true, exiting: false });
    exitState = reduceStreamingExitState(exitState, { type: "stream_change", active: false });
    expect(exitState).toEqual({ visible: true, exiting: true });
    exitState = reduceStreamingExitState(exitState, { type: "exit_done" });
    expect(exitState).toEqual({ visible: false, exiting: false });
  });

  test("double-Esc 500ms window respects overlay blocking, repeat guard, smart paste & draft isolation", () => {
    const esc = createDoubleEscController(500);
    expect(esc.handleEscape({ nowMs: 100, isStreaming: true, hasBlockingOverlay: true })).toBe(
      "ignored",
    );
    expect(esc.handleEscape({ nowMs: 200, isStreaming: true, hasBlockingOverlay: false })).toBe(
      "armed",
    );
    expect(
      esc.handleEscape({ nowMs: 250, isStreaming: true, hasBlockingOverlay: false, repeat: true }),
    ).toBe("ignored");
    expect(esc.handleEscape({ nowMs: 650, isStreaming: true, hasBlockingOverlay: false })).toBe(
      "stop",
    );

    expect(classifyClipboardPaste({ hasImage: true, hasPlainText: true })).toBe("text");
    expect(classifyClipboardPaste({ hasImage: true, hasPlainText: false })).toBe("image");

    const drafts = new ComposerDraftStore();
    drafts.set("t1", "线程 1 草稿");
    drafts.set("t2", "线程 2 草稿");
    expect(drafts.get("t1")).toBe("线程 1 草稿");
    expect(drafts.get("t2")).toBe("线程 2 草稿");
  });
});
