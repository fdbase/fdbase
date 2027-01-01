/**
 * MessageEditCard — NSH inline Rewind & Stop-↑ draft recall card (C12).
 * - Independent `signal` for editable message draft with Chinese IME guard.
 * - Exposes pure helpers for Stop + `↑` draft recall, Rewind draft merge,
 *   managed-worktree-only rollback guard, and async `request_decision` input parsing.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { ToneBadge, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "./motionPresets";

export interface StoppedRecallContext {
  lastMessageStatus?: string | null;
  hasQueuedMessages: boolean;
  composerEmpty: boolean;
}

/**
 * Stop + `↑` recall is enabled ONLY immediately after a manual Stop (`cancelled`)
 * when there are no queued messages and the composer input is empty.
 */
export function canRecallStoppedDraft(ctx: StoppedRecallContext): boolean {
  return ctx.lastMessageStatus === "cancelled" && !ctx.hasQueuedMessages && ctx.composerEmpty;
}

/**
 * Restores the rewound user message into the composer draft while preserving any
 * existing typed draft after it.
 */
export function mergeRewindDraft(rewoundContent: string, existingDraft: string): string {
  const base = rewoundContent.trim();
  const tail = existingDraft.trim();
  if (!tail) return base;
  if (!base) return tail;
  return `${base}\n\n${tail}`;
}

export interface WorktreeRollbackEligibility {
  isManagedWorktree: boolean;
  hasPreTurnSnapshot: boolean;
}

/**
 * Directory rollback is strictly limited to FDBase-managed worktrees with a
 * pre-turn Git snapshot; user main project directories are never touched.
 */
export function canRollbackWorktree(ctx: WorktreeRollbackEligibility): boolean {
  return ctx.isManagedWorktree && ctx.hasPreTurnSnapshot;
}

export type DecisionCardSubmission =
  | { kind: "option"; index: number }
  | { kind: "custom"; text: string };

/**
 * Parses direct composer replies to an async `request_decision` card:
 * 1-based option indices map to `option`, plain text maps to `custom`,
 * and slash commands (`/…`) are ignored so they remain normal commands.
 */
export function resolveDecisionCardSubmit(
  rawInput: string,
  optionCount: number,
): DecisionCardSubmission | null {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (parsed >= 1 && parsed <= optionCount) {
      return { kind: "option", index: parsed - 1 };
    }
  }
  return { kind: "custom", text: trimmed };
}

export interface MessageEditCardProps {
  messageId: string;
  initialContent: string;
  existingDraft?: string;
  isManagedWorktree?: boolean;
  hasPreTurnSnapshot?: boolean;
  recallHintVisible?: boolean;
  busy?: boolean;
  onConfirmRewind: (payload: {
    messageId: string;
    content: string;
    rollbackWorktree: boolean;
  }) => void;
  onRecallDraft?: () => void;
  onCancel: () => void;
  testID?: string;
}

export function MessageEditCard(props: MessageEditCardProps): JSX.Element {
  const draft = signal(mergeRewindDraft(props.initialContent, props.existingDraft ?? ""));
  const rollbackWorktree = signal(false);
  let composing = false;

  const allowWorktreeRollback = () =>
    canRollbackWorktree({
      isManagedWorktree: Boolean(props.isManagedWorktree),
      hasPreTurnSnapshot: Boolean(props.hasPreTurnSnapshot),
    });

  const canSubmit = () => !props.busy && draft().trim().length > 0;

  return (
    <View
      testID={props.testID ?? `message-edit-card-${props.messageId}`}
      style={AGENT_MOTION.popover}
      class="w-full rounded-[14px] bg-panel border border-outline p-3 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
          <ToneIcon name="rotate-ccw" size={14} class="tint-foreground shrink-0" />
          <Text class="text-sm font-medium text-foreground truncate">
            时光倒流（Rewind）
          </Text>
        </View>

        <If when={Boolean(props.recallHintVisible)}>
          <Button
            testID="message-edit-recall-stopped"
            style={AGENT_MOTION.press}
            onPress={() => props.onRecallDraft?.()}
            class="px-2 py-1 rounded-[8px] bg-tint-field flex-row items-center gap-1"
          >
            <ToneIcon name="arrow-up" size={12} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs text-ink-secondary">↑ 召回已停止草稿</Text>
          </Button>
        </If>
      </View>

      <View
        style={G2}
        class="px-2.5 py-2 rounded-[10px] bg-tint-field"
      >
        <Input
          value={draft()}
          placeholder="编辑消息并从此处重新开始…"
          accessibilityLabel="编辑回退消息"
          testID="message-edit-input"
          class="w-full text-sm text-foreground placeholder:text-ink-tertiary bg-transparent"
          onCompositionChange={({ composing: next }) => {
            composing = next;
          }}
          onChange={({ value }) => {
            if (!composing) draft.set(value);
          }}
        />
      </View>

      <If when={allowWorktreeRollback()}>
        <Button
          testID="message-edit-worktree-toggle"
          style={AGENT_MOTION.hover}
          onPress={() => rollbackWorktree.set(!rollbackWorktree())}
          class="w-full px-2.5 py-1.5 rounded-[8px] bg-tint-field flex-row items-center justify-between gap-2"
        >
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <ToneIcon name="undo-2" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs text-ink-secondary truncate">
              同时回滚托管 Worktree（自动创建 Before rewind 备份，永不碰主项目目录）
            </Text>
          </View>
          <ToneBadge label={rollbackWorktree() ? "已开启" : "关闭"} tone={rollbackWorktree() ? "accent" : "neutral"} />
        </Button>
      </If>

      <View class="flex-row items-center justify-end gap-2">
        <Button
          testID="message-edit-cancel"
          style={AGENT_MOTION.press}
          onPress={props.onCancel}
          class="px-3 py-1.5 rounded-[8px] bg-tint-field hover:bg-tint-strong"
        >
          <Text class="text-xs font-medium text-ink-secondary">取消</Text>
        </Button>

        <Button
          testID="message-edit-confirm"
          disabled={!canSubmit()}
          style={AGENT_MOTION.press}
          onPress={() => {
            if (!canSubmit()) return;
            props.onConfirmRewind({
              messageId: props.messageId,
              content: draft().trim(),
              rollbackWorktree: allowWorktreeRollback() && rollbackWorktree(),
            });
          }}
          class="px-3 py-1.5 rounded-[8px] bg-tint-strong"
        >
          <Text class="text-xs font-medium text-foreground">
            {props.busy ? "回退中…" : "回退并重新发送"}
          </Text>
        </Button>
      </View>
    </View>
  );
}
