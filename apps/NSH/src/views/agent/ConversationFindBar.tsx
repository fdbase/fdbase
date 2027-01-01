/**
 * ConversationFindBar — In-chat `⌘F` find bar wired to native `<TextView searchMatches>`
 * and `EscapeDismissStack` (ZC-33).
 */
import { effect, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { ToneIcon, ToneInput } from "../../ui";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";

export interface ConversationFindBarProps {
  open: boolean;
  query: string;
  currentIndex: number;
  totalMatches: number;
  onQueryChange: (next: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  testID?: string;
}

export function ConversationFindBar(props: ConversationFindBarProps): JSX.Element {
  effect(() => {
    if (!props.open) return undefined;
    return registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
      props.onClose();
      return true;
    });
  });

  const counterText = () => {
    if (!props.query.trim()) return "";
    if (props.totalMatches <= 0) return t("agent.find.noMatches");
    return t("agent.find.matches", {
      current: props.currentIndex + 1,
      total: props.totalMatches,
    });
  };

  return (
    <If when={props.open}>
      <View
        testID={props.testID ?? "agent-find-bar"}
        style={G2}
        class="w-full max-w-[780px] self-center mb-2 px-3 py-1.5 rounded-lg bg-panel border border-outline shadow-tone-s flex-row items-center gap-2"
      >
        <ToneIcon name="search" size={14} class="tint-ink-tertiary shrink-0" />
        <ToneInput
          value={props.query}
          autoFocus={true}
          placeholder={t("agent.find.placeholder")}
          accessibilityLabel={t("agent.find.placeholder")}
          testID="agent-find-input"
          class="flex-1"
          onChange={(val) => props.onQueryChange(val)}
          onSubmit={() => {
            props.onNext();
          }}
        />
        <If when={Boolean(counterText())}>
          <Text
            testID="agent-find-counter"
            class="text-xs text-ink-secondary tabular-nums shrink-0"
          >
            {counterText()}
          </Text>
        </If>
        <Button
          testID="agent-find-prev"
          accessibilityLabel={t("agent.find.prev")}
          disabled={props.totalMatches <= 0}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onPrev}
          class="w-7 h-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.96] disabled:opacity-35"
        >
          <ToneIcon name="chevron-up" size={14} class="tint-foreground" />
        </Button>
        <Button
          testID="agent-find-next"
          accessibilityLabel={t("agent.find.next")}
          disabled={props.totalMatches <= 0}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onNext}
          class="w-7 h-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.96] disabled:opacity-35"
        >
          <ToneIcon name="chevron-down" size={14} class="tint-foreground" />
        </Button>
        <Button
          testID="agent-find-close"
          accessibilityLabel={t("agent.find.close")}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onClose}
          class="w-7 h-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.96]"
        >
          <ToneIcon name="x" size={14} class="tint-ink-secondary" />
        </Button>
      </View>
    </If>
  );
}
