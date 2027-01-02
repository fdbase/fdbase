/**
 * AgentHubSidebarSections — ADR-0008 §5 unified AI Hub left sidebar header sections:
 * 1. Pinned Super Agent (总管) row with monochrome star icon + single 3-state dot
 * 2. Conditional "需要我处理 (Needs You)" row (strictly hidden when count === 0)
 * 3. Conditional "后台进行中" worker conversations (click to enter & chat directly)
 * 4. Optional sub-mode links (专职岗位 / 自动化工作流) gated by child plugins
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem } from "nsh/base";
import {
  type AgentHubSubMode,
  resolveSingleDotState,
  type SingleDotState,
  singleDotColorClass,
  type WorkerConversationSummary,
} from "../../lib/agentHubTypes";
import { resolvedLocale, t } from "../../lib/i18n";
import { isSpacePluginEnabled } from "../../lib/store";
import { ToneIcon } from "../../ui";
import { CommAvatar } from "./CommAvatar";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface AgentHubSidebarSectionsProps {
  subMode: AgentHubSubMode;
  activeConversationId: string;
  supervisorConversationId: string | null;
  supervisorPinned?: boolean;
  supervisorRunning?: boolean;
  supervisorDot: SingleDotState;
  needsYouCount: number;
  needsYouDot: SingleDotState;
  workers: WorkerConversationSummary[];
  onOpenSupervisor: () => void;
  onUnpinSupervisor?: () => void;
  onOpenNeedsYou: () => void;
  onOpenWorker: (convId: string) => void;
  onSelectSubMode: (mode: AgentHubSubMode) => void;
}

function SingleSemanticDot(props: { dot: SingleDotState; testID?: string }): JSX.Element {
  return (
    <If when={props.dot !== null}>
      <View
        testID={props.testID}
        class={`w-2 h-2 rounded-full shrink-0 ${singleDotColorClass(props.dot)}`}
      />
    </If>
  );
}

export function AgentHubSidebarSections(props: AgentHubSidebarSectionsProps): JSX.Element {
  const supCtxOpen = signal(false);
  const isZh = () => resolvedLocale() === "zh-CN";
  const showPinnedSupervisor = () => props.supervisorPinned !== false;
  const supervisorSelected = () =>
    props.subMode === "chat" &&
    Boolean(props.supervisorConversationId) &&
    props.activeConversationId === props.supervisorConversationId;
  const botsEnabled = () => isSpacePluginEnabled("core.bots");
  const workflowsEnabled = () => isSpacePluginEnabled("core.workflows");

  return (
    <View testID="agent-hub-sidebar-sections" class="px-2 pb-1.5 gap-1 shrink-0">
      {/* 1. AI Contact (default pinned out-of-the-box, freely unpinnable via context menu) */}
      <If when={showPinnedSupervisor()}>
        <ContextMenu
          open={supCtxOpen()}
          closeOnPressOutside={false}
          offset={4}
          popupStyle={resolveMotionStyle(AGENT_MOTION.popover)}
          popupClass="w-[168px] rounded-md bg-panel border border-outline shadow-tone-m p-1"
          onOpenChange={({ open }) => supCtxOpen.set(open)}
          onCancel={() => supCtxOpen.set(false)}
          trigger={
            <Button
              testID="agent-hub-supervisor-row"
              selected={supervisorSelected()}
              accessibilityLabel={isZh() ? "总管（Super Agent）" : "Super Agent"}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={props.onOpenSupervisor}
              class={`w-full px-2.5 py-2 rounded-sm flex-row items-center justify-between gap-2 ${
                supervisorSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
              }`}
            >
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <CommAvatar
                  variant="agent"
                  label={isZh() ? "总管" : "Super Agent"}
                  size="sm"
                  breathing={props.supervisorRunning}
                  testID="agent-hub-supervisor-avatar"
                />
                <Text class="text-base truncate text-foreground">
                  {isZh() ? "总管" : "Super Agent"}
                </Text>
              </View>
              <SingleSemanticDot dot={props.supervisorDot} testID="agent-hub-supervisor-dot" />
            </Button>
          }
        >
          <MenuItem
            testID="comm-supervisor-unpin-item"
            onSelect={() => {
              supCtxOpen.set(false);
              props.onUnpinSupervisor?.();
            }}
          >
            <Text class="text-base text-foreground">{t("agent.threads.unpin")}</Text>
          </MenuItem>
        </ContextMenu>
      </If>

      {/* 2. Conditional "需要我处理 (Needs You)" — strictly hidden when count === 0 */}
      <If when={props.needsYouCount > 0}>
        <Button
          testID="agent-hub-needs-you-row"
          selected={props.subMode === "needs_you"}
          accessibilityLabel={isZh() ? "需要我处理" : "Needs You"}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={props.onOpenNeedsYou}
          class={`w-full px-3 py-2 rounded-sm flex-row items-center justify-between gap-2 ${
            props.subMode === "needs_you"
              ? "bg-tint-strong"
              : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="bell" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">
              {isZh() ? "需要我处理" : "Needs You"}
            </Text>
          </View>
          <SingleSemanticDot
            dot={props.needsYouDot ?? "needs_you"}
            testID="agent-hub-needs-you-dot"
          />
        </Button>
      </If>

      {/* 3. Conditional "后台进行中" Worker Sub-Conversations */}
      <If when={props.workers.length > 0}>
        <View testID="agent-hub-workers-section" class="pt-1.5 border-t border-border gap-0.5">
          <Text class="px-3 pt-1 pb-0.5 text-sm text-ink-tertiary">
            {isZh() ? "后台进行中" : "Background Workers"}
          </Text>
          <Each of={props.workers} key={(w) => w.conversation.id}>
            {(worker) => {
              const isSelected = () =>
                props.subMode === "chat" && props.activeConversationId === worker().conversation.id;
              const dot = () =>
                resolveSingleDotState({
                  dot_priority: worker().dot_priority,
                  attention_dot: worker().conversation.attention_dot,
                  needs_approval: worker().conversation.needs_approval,
                  blocked: worker().status === "blocked",
                  failed: worker().conversation.failed,
                  unread: worker().conversation.unread,
                });
              const subtitle = () =>
                worker().executor?.compute_node_id ||
                worker().blocked_reason ||
                (worker().status === "blocked"
                  ? isZh()
                    ? "等待处理"
                    : "Blocked"
                  : isZh()
                    ? "执行中"
                    : "Running");

              return (
                <Button
                  testID={`agent-hub-worker-${worker().conversation.id}`}
                  selected={isSelected()}
                  accessibilityLabel={worker().conversation.title}
                  style={resolveMotionStyle(AGENT_MOTION.hover)}
                  onPress={() => props.onOpenWorker(worker().conversation.id)}
                  class={`w-full px-3 py-1.5 rounded-sm flex-row items-center justify-between gap-2 ${
                    isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base text-foreground truncate">
                      {worker().conversation.title}
                    </Text>
                    <Text class="text-sm text-ink-tertiary truncate">{subtitle()}</Text>
                  </View>
                  <SingleSemanticDot
                    dot={dot()}
                    testID={`agent-hub-worker-dot-${worker().conversation.id}`}
                  />
                </Button>
              );
            }}
          </Each>
        </View>
      </If>

      {/* 4. Child-Plugin Sub-Modes inside the unified AI Hub (no parallel top-level nav) */}
      <If when={botsEnabled() || workflowsEnabled()}>
        <View
          testID="agent-hub-submode-strip"
          class="pt-1.5 border-t border-border flex-row items-center gap-1"
        >
          <If when={botsEnabled()}>
            <Button
              testID="agent-hub-submode-bots"
              selected={props.subMode === "bots"}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() =>
                props.onSelectSubMode(props.subMode === "bots" ? "chat" : "bots")
              }
              class={`flex-1 h-8 px-2 rounded-sm flex-row items-center justify-center gap-1.5 ${
                props.subMode === "bots" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <ToneIcon name="users" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">
                {isZh() ? "专职岗位" : "Roles"}
              </Text>
            </Button>
          </If>
          <If when={workflowsEnabled()}>
            <Button
              testID="agent-hub-submode-workflows"
              selected={props.subMode === "workflows"}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() =>
                props.onSelectSubMode(props.subMode === "workflows" ? "chat" : "workflows")
              }
              class={`flex-1 h-8 px-2 rounded-sm flex-row items-center justify-center gap-1.5 ${
                props.subMode === "workflows" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <ToneIcon name="workflow" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">
                {isZh() ? "工作流" : "Workflows"}
              </Text>
            </Button>
          </If>
        </View>
      </If>

      <View class="h-[1px] bg-border mt-0.5" />
    </View>
  );
}
