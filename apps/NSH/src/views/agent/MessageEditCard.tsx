/**
 * MessageEditCard — Inline "edit & resend" + Rewind / Stop-↑ draft recall editor (C12 + ZCode).
 * - Independent `linkedSignal` for editable message draft with CJK IME `onCompositionChange` guard.
 * - Non-empty validation, zero-leak `Esc` keymap cleanup, bilingual ZH/EN copy via `resolvedLocale()`.
 * - Exposes C12 pure helpers (`canRecallStoppedDraft`, `mergeRewindDraft`, `canRollbackWorktree`,
 *   `resolveDecisionCardSubmit`) and optional managed-worktree rollback + stopped-draft recall UI.
 */
import { computed, effect, type JSX, linkedSignal, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { AGENT_MOTION } from "./motionPresets";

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
  messageId?: string;
  initialContent: string;
  existingDraft?: string;
  isManagedWorktree?: boolean;
  hasPreTurnSnapshot?: boolean;
  recallHintVisible?: boolean;
  busy?: boolean;
  onConfirm?: (nextContent: string) => void | Promise<void>;
  onConfirmRewind?: (payload: {
    messageId: string;
    content: string;
    rollbackWorktree: boolean;
  }) => void | Promise<void>;
  onRecallDraft?: () => void;
  onCancel: () => void;
  testIDPrefix?: string;
  testID?: string;
}

const COPY = {
  zh: {
    rewindTitle: "时光倒流（Rewind）",
    recallStopped: "↑ 召回已停止草稿",
    worktreeRollback: "同时回滚托管 Worktree（保留备份）",
    enabled: "已开启",
    disabled: "关闭",
    placeholder: "编辑消息内容…",
    inputA11y: "编辑消息",
    emptyError: "消息内容不能为空",
    escHint: "Esc 取消",
    cancel: "取消",
    confirm: "保存并重发",
    confirmRewind: "回退并重新发送",
  },
  en: {
    rewindTitle: "Rewind",
    recallStopped: "↑ Recall stopped draft",
    worktreeRollback: "Also roll back managed worktree (creates backup)",
    enabled: "On",
    disabled: "Off",
    placeholder: "Edit message…",
    inputA11y: "Edit message",
    emptyError: "Message cannot be empty",
    escHint: "Esc to cancel",
    cancel: "Cancel",
    confirm: "Save & resend",
    confirmRewind: "Rewind & resend",
  },
} as const;

export function MessageEditCard(props: MessageEditCardProps): JSX.Element {
  const draft = linkedSignal(() =>
    props.existingDraft ? mergeRewindDraft(props.initialContent, props.existingDraft) : props.initialContent,
  );
  const focused = signal(false);
  const rollbackWorktree = signal(false);
  const validationError = linkedSignal<string | null>(() => {
    void props.initialContent;
    return null;
  });
  let composing = false;

  const prefix = () => props.testIDPrefix ?? "message-edit-card";
  const rootTestID = () => props.testID ?? prefix();
  const copy = computed(() => (resolvedLocale() === "en" ? COPY.en : COPY.zh));
  const allowWorktreeRollback = computed<boolean>(() =>
    canRollbackWorktree({
      isManagedWorktree: Boolean(props.isManagedWorktree),
      hasPreTurnSnapshot: Boolean(props.hasPreTurnSnapshot),
    }),
  );
  const isRewindMode = computed<boolean>(() => Boolean(props.onConfirmRewind && !props.onConfirm));
  const canConfirm = computed<boolean>(() => !props.busy && draft().trim().length > 0);

  const handleConfirm = () => {
    if (composing || props.busy) return;
    const next = draft().trim();
    if (!next) {
      validationError.set(copy().emptyError);
      return;
    }
    validationError.set(null);
    if (props.onConfirm) {
      void Promise.resolve(props.onConfirm(next));
    }
    if (props.onConfirmRewind) {
      void Promise.resolve(
        props.onConfirmRewind({
          messageId: props.messageId ?? "",
          content: next,
          rollbackWorktree: allowWorktreeRollback() && rollbackWorktree(),
        }),
      );
    }
  };

  effect(() => {
    const unregister = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
      if (composing || props.busy) return true;
      props.onCancel();
      return true;
    });
    return () => unregister();
  });

  return (
    <View
      testID={rootTestID()}
      style={AGENT_MOTION.hover}
      class={`w-full rounded-[16px] bg-composer border p-3 gap-2.5 ${
        focused() ? "border-ring" : "border-outline"
      }`}
    >
      <If when={isRewindMode() || Boolean(props.recallHintVisible)}>
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <ToneIcon name="rotate-ccw" size={14} class="tint-foreground shrink-0" />
            <Text class="text-base font-medium text-foreground truncate">{copy().rewindTitle}</Text>
          </View>

          <If when={Boolean(props.recallHintVisible)}>
            <Button
              testID="message-edit-recall-stopped"
              style={AGENT_MOTION.press}
              onPress={() => props.onRecallDraft?.()}
              class="px-2.5 py-1 rounded-[8px] bg-tint-field flex-row items-center gap-1"
            >
              <ToneIcon name="arrow-up" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-ink-secondary">{copy().recallStopped}</Text>
            </Button>
          </If>
        </View>
      </If>

      <Input
        testID={`${prefix()}-input`}
        value={draft()}
        placeholder={copy().placeholder}
        accessibilityLabel={copy().inputA11y}
        multiline={true}
        autoFocus={true}
        autoCorrect={false}
        spellCheck={false}
        readonly={Boolean(props.busy)}
        submitBehavior="submit"
        class="w-full min-h-[56px] max-h-[200px] px-1 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        onCompositionChange={({ composing: isComposing }) => {
          composing = isComposing;
        }}
        onChange={({ value }) => {
          draft.set(value);
          if (validationError() && value.trim().length > 0) validationError.set(null);
        }}
        onSubmit={handleConfirm}
      />

      <If when={allowWorktreeRollback()}>
        <Button
          testID="message-edit-worktree-toggle"
          style={AGENT_MOTION.hover}
          onPress={() => rollbackWorktree.set(!rollbackWorktree())}
          class="w-full px-2.5 py-2 rounded-[8px] bg-tint-field flex-row items-center justify-between gap-2"
        >
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <ToneIcon name="undo-2" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-ink-secondary truncate">{copy().worktreeRollback}</Text>
          </View>
          <ToneBadge
            label={rollbackWorktree() ? copy().enabled : copy().disabled}
            tone={rollbackWorktree() ? "accent" : "neutral"}
          />
        </Button>
      </If>

      <If when={Boolean(validationError())}>
        <Text testID={`${prefix()}-error`} class="text-sm text-destructive px-1">
          {validationError() ?? ""}
        </Text>
      </If>

      <View class="flex-row items-center justify-between gap-2 pt-0.5">
        <Text class="text-xs text-ink-tertiary px-1">{copy().escHint}</Text>
        <View class="flex-row items-center gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            label={copy().cancel}
            disabled={Boolean(props.busy)}
            testID={`${prefix()}-cancel`}
            onPress={() => {
              if (!props.busy) props.onCancel();
            }}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={isRewindMode() ? copy().confirmRewind : copy().confirm}
            busy={Boolean(props.busy)}
            disabled={!canConfirm()}
            testID={`${prefix()}-confirm`}
            onPress={handleConfirm}
          />
        </View>
      </View>
    </View>
  );
}
