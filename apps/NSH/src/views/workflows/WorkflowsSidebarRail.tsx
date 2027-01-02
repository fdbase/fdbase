/**
 * WorkflowsSidebarRail — Left roster column for space workflow definitions.
 * Follows Tone UI / Codync 272px Roster geometry (`bg-surface`, `54px` header, circular outline actions,
 * IME-guarded search input, trigger kind filter, per-row enabled toggle).
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { WorkflowDefinitionSummary } from "../../api/workflows";
import { t } from "../../lib/i18n";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  ALL_TRIGGER_KINDS,
  triggerKindLabel,
  type WorkflowTriggerFilter,
} from "./workflowsModel";

export interface WorkflowsSidebarRailProps {
  workflows: () => WorkflowDefinitionSummary[];
  totalCount: () => number;
  selectedId: () => string | null;
  loading: () => boolean;
  togglingId: () => string | null;
  triggerFilter: () => WorkflowTriggerFilter;
  onSearchCommitted: (query: string) => void;
  onTriggerFilterChange: (filter: WorkflowTriggerFilter) => void;
  onSelect: (workflowId: string) => void;
  onToggleEnabled: (workflow: WorkflowDefinitionSummary, nextEnabled: boolean) => void;
  onCreate: () => void;
  onRefresh: () => void;
}

export function WorkflowsSidebarRail(props: WorkflowsSidebarRailProps): JSX.Element {
  const searchDraft = signal("");

  const filterChips: readonly { value: WorkflowTriggerFilter; label: () => string }[] = [
    { value: "all", label: () => t("common.all") },
    ...ALL_TRIGGER_KINDS.map((kind) => ({
      value: kind as WorkflowTriggerFilter,
      label: () => triggerKindLabel(kind),
    })),
  ];

  return (
    <View
      testID="workflows-sidebar-rail"
      class="w-[276px] shrink-0 bg-surface border-r border-border flex-col overflow-hidden"
    >
      {/* 54px Roster Header */}
      <View class="h-[54px] px-3.5 flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-lg font-semibold text-foreground truncate">
            {t("workflows.title")}
          </Text>
          <Text
            testID="workflows-total-count"
            class="text-xs text-ink-tertiary tabular-nums"
          >
            {String(props.totalCount())}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            testID="workflows-refresh-btn"
            accessibilityLabel={t("common.refresh")}
            disabled={props.loading()}
            style={resolveMotionStyle(MOTION.press)}
            onPress={props.onRefresh}
            class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
          </Button>
          <Button
            testID="workflows-create-btn"
            accessibilityLabel={t("workflows.create")}
            style={resolveMotionStyle(MOTION.press)}
            onPress={props.onCreate}
            class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="plus" size={15} class="tint-foreground" />
          </Button>
        </View>
      </View>

      {/* Search + Trigger Filter */}
      <View class="px-3 pb-2.5 gap-2 shrink-0">
        <ToneInput
          testID="workflows-search-input"
          value={searchDraft()}
          placeholder={t("workflows.searchPlaceholder")}
          prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
          onChange={(val) => searchDraft.set(val)}
          onCommittedChange={(val) => props.onSearchCommitted(val)}
        />
        <View class="flex-row items-center gap-1 flex-wrap">
          <Each of={filterChips} key={(chip) => chip.value}>
            {(chip) => {
              const active = () => props.triggerFilter() === chip().value;
              return (
                <Button
                  testID={`workflows-filter-${chip().value}`}
                  selected={active()}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onTriggerFilterChange(chip().value)}
                  class={`min-h-7 py-1 px-2.5 rounded-full items-center justify-center active:scale-[0.97] ${
                    active()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-sm ${
                      active() ? "font-medium text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {chip().label()}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Workflow Definition List */}
      <Scroll class="flex-1" contentClass="px-2.5 pb-4 gap-1">
        <If
          when={props.workflows().length > 0}
          else={
            <View class="py-8 px-2">
              <ToneEmpty
                title={
                  props.totalCount() === 0
                    ? t("workflows.emptyTitle")
                    : t("workflows.noMatchingTitle")
                }
                description={
                  props.totalCount() === 0
                    ? t("workflows.emptyDesc")
                    : undefined
                }
                actionLabel={props.totalCount() === 0 ? t("workflows.create") : undefined}
                onAction={props.totalCount() === 0 ? props.onCreate : undefined}
              />
            </View>
          }
        >
          <Each of={props.workflows()} key={(wf) => wf.id}>
            {(wf) => {
              const isSelected = () => props.selectedId() === wf().id;
              const isBusy = () => props.togglingId() === wf().id;
              return (
                <View
                  testID={`workflow-item-${wf().id}`}
                  style={G2}
                  class={`rounded-[12px] px-2.5 py-2 flex-row items-center gap-2 ${
                    isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Button
                    testID={`workflow-select-${wf().id}`}
                    selected={isSelected()}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => props.onSelect(wf().id)}
                    class="flex-1 min-w-0 gap-1 items-start active:scale-[0.99]"
                  >
                    <View class="flex-row items-center gap-1.5 w-full min-w-0">
                      <Text
                        class={`text-base truncate flex-1 ${
                          isSelected()
                            ? "font-medium text-foreground"
                            : "text-foreground"
                        }`}
                      >
                        {wf().name}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      <ToneBadge label={triggerKindLabel(wf().trigger_kind)} tone="neutral" />
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {t("workflows.stepCountMeta", { count: wf().steps.length })}
                      </Text>
                      <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                        {`v${wf().version}`}
                      </Text>
                    </View>
                  </Button>
                  <ToneSwitch
                    testID={`workflow-toggle-${wf().id}`}
                    size="sm"
                    checked={wf().enabled}
                    disabled={isBusy()}
                    accessibilityLabel={t("workflows.toggleEnabledA11y", { name: wf().name })}
                    onChange={(next) => props.onToggleEnabled(wf(), next)}
                  />
                </View>
              );
            }}
          </Each>
        </If>
      </Scroll>

      {/* Subtle footer shortcut when list is non-empty */}
      <If when={props.totalCount() > 0}>
        <View class="px-3 py-2 border-t border-border">
          <ToneButton
            testID="workflows-rail-new-btn"
            variant="secondary"
            size="sm"
            class="w-full"
            label={t("workflows.create")}
            onPress={props.onCreate}
          >
            <ToneIcon name="plus" size={13} class="tint-foreground" />
          </ToneButton>
        </View>
      </If>
    </View>
  );
}
