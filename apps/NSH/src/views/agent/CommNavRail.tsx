/**
 * CommNavRail — Column 1 (48px) WeChat vertical icon rail (`bg-surface border-r border-border`):
 * top 3 icons (`消息 / 联系人 / 话题`), bottom 2 quiet icons (`待处理` amber dot / `工作流`).
 */
import { type JSX, View } from "nsh";
import { Button } from "nsh/base";
import { type SingleDotState, singleDotColorClass } from "../../lib/agentHubTypes";
import { t } from "../../lib/i18n";
import { ToneIcon, type ToneIconName, ToneTooltip } from "../../ui";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export type CommRailSection = "messages" | "contacts" | "topics" | "needs_you" | "workflows";

function RailBtn(props: { icon: ToneIconName; label: string; active: boolean; dot?: SingleDotState; dotTestID?: string; testID: string; onPress: () => void }): JSX.Element {
  return (
    <Button testID={props.testID} selected={props.active} accessibilityLabel={props.label} tooltip={<ToneTooltip label={props.label} placement="right" />} style={resolveMotionStyle(AGENT_MOTION.press)} onPress={props.onPress} class={`w-9 h-9 rounded-md relative items-center justify-center active:scale-[0.96] ${props.active ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}>
      <ToneIcon name={props.icon} size={17} class={props.active ? "tint-foreground" : "tint-ink-secondary"} />
      <If when={Boolean(props.dot)}><View testID={props.dotTestID} class={`w-2 h-2 rounded-full absolute top-[5px] right-[5px] ${singleDotColorClass(props.dot ?? null)}`} /></If>
    </Button>
  );
}

export function CommNavRail(props: { activeSection: CommRailSection; messagesDot: SingleDotState; needsYouCount: number; workflowsEnabled: boolean; onSelectSection: (s: CommRailSection) => void }): JSX.Element {
  return (
    <View testID="comm-nav-rail" class="w-[48px] shrink-0 h-full bg-surface border-r border-border flex-col items-center justify-between py-2.5">
      <View class="flex-col items-center gap-1.5">
        <RailBtn icon="message-square" label={t("comm.tab.messages")} active={props.activeSection === "messages"} dot={props.activeSection === "messages" ? null : props.messagesDot} dotTestID="comm-rail-messages-dot" testID="comm-rail-messages" onPress={() => props.onSelectSection("messages")} />
        <RailBtn icon="users" label={t("comm.tab.contacts")} active={props.activeSection === "contacts"} testID="comm-rail-contacts" onPress={() => props.onSelectSection("contacts")} />
        <RailBtn icon="hash" label={t("comm.tab.topics")} active={props.activeSection === "topics"} testID="comm-rail-topics" onPress={() => props.onSelectSection("topics")} />
      </View>
      <View class="flex-col items-center gap-1.5">
        <RailBtn icon="bell" label={t("comm.rail.needsYou")} active={props.activeSection === "needs_you"} dot={props.needsYouCount > 0 ? "needs_you" : null} dotTestID="comm-rail-needs-you-dot" testID="comm-rail-needs-you" onPress={() => props.onSelectSection("needs_you")} />
        <If when={props.workflowsEnabled}><RailBtn icon="git-branch" label={t("nav.workflows")} active={props.activeSection === "workflows"} testID="comm-rail-workflows" onPress={() => props.onSelectSection("workflows")} /></If>
      </View>
    </View>
  );
}
