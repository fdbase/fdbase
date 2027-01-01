import { describe, expect, test } from "nsh/test";
import {
  canRecallStoppedDraft,
  canRollbackWorktree,
  mergeRewindDraft,
  resolveDecisionCardSubmit,
} from "./MessageEditCard";

describe("C12 NSH rewind, Stop-↑ recall, managed worktree rollback and decision card input", () => {
  test("Stop + ↑ recall is active only immediately after manual Stop with empty composer and no queue", () => {
    expect(
      canRecallStoppedDraft({
        lastMessageStatus: "cancelled",
        hasQueuedMessages: false,
        composerEmpty: true,
      }),
    ).toBe(true);

    expect(
      canRecallStoppedDraft({
        lastMessageStatus: "completed",
        hasQueuedMessages: false,
        composerEmpty: true,
      }),
    ).toBe(false);

    expect(
      canRecallStoppedDraft({
        lastMessageStatus: "cancelled",
        hasQueuedMessages: true,
        composerEmpty: true,
      }),
    ).toBe(false);

    expect(
      canRecallStoppedDraft({
        lastMessageStatus: "cancelled",
        hasQueuedMessages: false,
        composerEmpty: false,
      }),
    ).toBe(false);
  });

  test("mergeRewindDraft restores rewound message ahead of any existing composer draft", () => {
    expect(mergeRewindDraft("原消息", "")).toBe("原消息");
    expect(mergeRewindDraft("原消息", "补充草稿")).toBe("原消息\n\n补充草稿");
    expect(mergeRewindDraft("  ", "仅草稿")).toBe("仅草稿");
  });

  test("canRollbackWorktree permits rollback only for managed worktrees with a pre-turn snapshot", () => {
    expect(canRollbackWorktree({ isManagedWorktree: true, hasPreTurnSnapshot: true })).toBe(true);
    expect(canRollbackWorktree({ isManagedWorktree: false, hasPreTurnSnapshot: true })).toBe(false);
    expect(canRollbackWorktree({ isManagedWorktree: true, hasPreTurnSnapshot: false })).toBe(false);
  });

  test("resolveDecisionCardSubmit maps 1-based options, custom text, and ignores slash commands", () => {
    expect(resolveDecisionCardSubmit("1", 3)).toEqual({ kind: "option", index: 0 });
    expect(resolveDecisionCardSubmit("3", 3)).toEqual({ kind: "option", index: 2 });
    expect(resolveDecisionCardSubmit("4", 3)).toEqual({ kind: "custom", text: "4" });
    expect(resolveDecisionCardSubmit("自定义方案", 3)).toEqual({
      kind: "custom",
      text: "自定义方案",
    });
    expect(resolveDecisionCardSubmit("/plan refactor", 3)).toBeNull();
    expect(resolveDecisionCardSubmit("   ", 3)).toBeNull();
  });
});
