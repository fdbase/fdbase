/**
 * MessageEditCard — Inline "edit & resend" editor for user chat messages.
 * Independent field signal, CJK IME `onCompositionChange` guard, non-empty validation,
 * and zero-leak `Esc` keymap cleanup with bilingual ZH/EN copy via `resolvedLocale()`.
 */
import { computed, effect, type JSX, keymap, linkedSignal, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneButton } from "../../ui";
import { AGENT_MOTION } from "./motionPresets";

export interface MessageEditCardProps {
  initialContent: string;
  busy?: boolean;
  onConfirm: (nextContent: string) => void | Promise<void>;
  onCancel: () => void;
  testIDPrefix?: string;
}

const COPY = {
  zh: {
    placeholder: "编辑消息内容…",
    inputA11y: "编辑消息",
    emptyError: "消息内容不能为空",
    escHint: "Esc 取消",
    cancel: "取消",
    confirm: "保存并重发",
  },
  en: {
    placeholder: "Edit message…",
    inputA11y: "Edit message",
    emptyError: "Message cannot be empty",
    escHint: "Esc to cancel",
    cancel: "Cancel",
    confirm: "Save & resend",
  },
} as const;

export function MessageEditCard(props: MessageEditCardProps): JSX.Element {
  const draft = linkedSignal(() => props.initialContent);
  const focused = signal(false);
  const validationError = linkedSignal<string | null>(() => {
    void props.initialContent;
    return null;
  });
  let composing = false;

  const prefix = () => props.testIDPrefix ?? "message-edit-card";
  const copy = computed(() => (resolvedLocale() === "en" ? COPY.en : COPY.zh));
  const canConfirm = computed<boolean>(() => !props.busy && draft().trim().length > 0);

  const handleConfirm = () => {
    if (composing || props.busy) return;
    const next = draft().trim();
    if (!next) {
      validationError.set(copy().emptyError);
      return;
    }
    validationError.set(null);
    void Promise.resolve(props.onConfirm(next));
  };

  effect(() => {
    const unbind = keymap.bind(
      "escape",
      () => {
        if (composing || props.busy) return;
        props.onCancel();
      },
      { when: "always" },
    );
    return () => unbind();
  });

  return (
    <View
      testID={prefix()}
      style={AGENT_MOTION.hover}
      class={`w-full rounded-[16px] bg-composer border p-3 gap-2.5 ${
        focused() ? "border-ring" : "border-outline"
      }`}
    >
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

      <If when={Boolean(validationError())}>
        <Text testID={`${prefix()}-error`} class="text-xs text-destructive px-1">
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
            label={copy().confirm}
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
