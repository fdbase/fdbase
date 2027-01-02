/**
 * SidePaneTabOverview — `⌄` Popover in the 48px Side Pane tab bar.
 * Lists searchable open tabs + recently closed tabs with one-click restore.
 * Shown when `visibleTabs.length >= 2 || recentClosed.length > 0` (`docs/design/side-pane.md` §2).
 */
import { cleanup, computed, type JSX, type Placement, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { MOTION, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import { directionalPopoverClasses } from "../shellHelpers";
import {
  activateSidePaneTab,
  activeSidePaneTabId,
  closeSidePaneTab,
  recentClosedTabs,
  reopenClosedTab,
  visibleSidePaneTabs,
} from "./sidePaneStore";
import { defaultIconForTabKind } from "./sidePaneTypes";

export function SidePaneTabOverview(): JSX.Element {
  const open = signal(false);
  const placement = signal<Placement>("bottom");
  const query = signal("");

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
    if (!open()) return false;
    open.set(false);
    query.set("");
    return true;
  });
  cleanup(unregisterEsc);

  const shouldShowTrigger = computed<boolean>(
    () => visibleSidePaneTabs().length >= 2 || recentClosedTabs().length > 0,
  );

  const normalizedQuery = computed<string>(() => query().trim().toLowerCase());

  const filteredOpen = computed(() => {
    const q = normalizedQuery();
    const list = visibleSidePaneTabs();
    if (!q) return list;
    return list.filter(
      (tab) =>
        tab.title.toLowerCase().includes(q) ||
        (tab.subtitle ?? "").toLowerCase().includes(q) ||
        tab.kind.toLowerCase().includes(q),
    );
  });

  const filteredClosed = computed(() => {
    const q = normalizedQuery();
    const list = recentClosedTabs().map((entry, originalIndex) => ({ entry, originalIndex }));
    if (!q) return list;
    return list.filter(
      ({ entry }) =>
        entry.tab.title.toLowerCase().includes(q) ||
        (entry.tab.subtitle ?? "").toLowerCase().includes(q) ||
        entry.tab.kind.toLowerCase().includes(q),
    );
  });

  const popoverAnimClass = () => directionalPopoverClasses(placement());

  return (
    <If when={shouldShowTrigger()}>
      <Popover
        open={open()}
        placement="bottom"
        align="start"
        offset={6}
        popupStyle={MOTION.popover}
        popupStartingClass={popoverAnimClass()}
        popupEndingClass={popoverAnimClass()}
        popupClass="w-[280px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-2 gap-2"
        onPosition={({ placement: next }) => placement.set(next)}
        onOpenChange={({ open: next }) => {
          open.set(next);
          if (!next) query.set("");
        }}
        trigger={
          <Button
            testID="sidepane-tab-overview-trigger"
            accessibilityLabel={t("sidepane.overview")}
            tooltip={<ToneTooltip label={t("sidepane.overview")} placement="bottom" />}
            style={MOTION.press}
            class={`h-7 w-7 items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] shrink-0 ${
              open() ? "bg-tint-strong" : ""
            }`}
          >
            <ToneIcon
              name="chevron-down"
              size={14}
              class={open() ? "tint-foreground" : "tint-ink-secondary"}
            />
          </Button>
        }
      >
        <View testID="sidepane-tab-overview-popover" class="gap-2">
          <ToneInput
            value={query()}
            autoFocus={true}
            placeholder={t("sidepane.overviewSearchPlaceholder")}
            testID="sidepane-overview-search"
            onChange={(v) => query.set(v)}
          />

          <Scroll class="max-h-[300px]" contentClass="gap-2">
            <If when={filteredOpen().length > 0}>
              <View class="gap-0.5">
                <Text class="px-2 py-0.5 text-sm font-medium text-ink-tertiary">
                  {t("sidepane.overviewOpenSection")}
                </Text>
                <Each of={filteredOpen()} key={(tab) => tab.id}>
                  {(tab) => {
                    const isActive = () => activeSidePaneTabId() === tab().id;
                    return (
                      <View
                        class={`flex-row items-center gap-1 rounded-[8px] px-1.5 py-1 hover:bg-tint-field ${
                          isActive() ? "bg-tint-group" : ""
                        }`}
                      >
                        <Button
                          testID={`sidepane-overview-open-${tab().key}`}
                          onPress={() => {
                            activateSidePaneTab(tab().id);
                            open.set(false);
                            query.set("");
                          }}
                          class="flex-1 min-w-0 flex-row items-center gap-2 py-0.5 px-1"
                        >
                          <ToneIcon
                            name={tab().icon ?? defaultIconForTabKind(tab().kind)}
                            size={13}
                            class={isActive() ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
                          />
                          <View class="flex-1 min-w-0">
                            <Text
                              class={`text-base truncate ${
                                isActive() ? "font-medium text-foreground" : "text-foreground"
                              }`}
                            >
                              {tab().title}
                            </Text>
                          </View>
                          <If when={tab().pinned}>
                            <ToneIcon name="bookmark" size={11} class="tint-ink-tertiary shrink-0" />
                          </If>
                        </Button>
                        <Button
                          testID={`sidepane-overview-close-${tab().key}`}
                          accessibilityLabel={t("sidepane.closeTab")}
                          onPress={() => closeSidePaneTab(tab().id)}
                          class="h-5 w-5 items-center justify-center rounded-[6px] hover:bg-tint-strong shrink-0"
                        >
                          <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                        </Button>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>

            <If when={filteredClosed().length > 0}>
              <View class="gap-0.5">
                <If when={filteredOpen().length > 0}>
                  <View class="h-[1px] bg-border my-1" />
                </If>
                <Text class="px-2 py-0.5 text-sm font-medium text-ink-tertiary">
                  {t("sidepane.overviewClosedSection")}
                </Text>
                <Each of={filteredClosed()} key={(row) => `${row.entry.tab.key}-${row.entry.closedAt}`}>
                  {(row) => (
                    <Button
                      testID={`sidepane-overview-restore-${row().entry.tab.key}`}
                      style={MOTION.hover}
                      onPress={() => {
                        reopenClosedTab(row().originalIndex);
                        open.set(false);
                        query.set("");
                      }}
                      class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <ToneIcon
                          name={row().entry.tab.icon ?? defaultIconForTabKind(row().entry.tab.kind)}
                          size={13}
                          class="tint-ink-tertiary shrink-0"
                        />
                        <Text class="text-base text-ink-secondary truncate">
                          {row().entry.tab.title}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1 shrink-0">
                        <ToneIcon name="rotate-ccw" size={11} class="tint-ink-tertiary" />
                        <Text class="text-sm text-ink-tertiary">{t("sidepane.restoreTab")}</Text>
                      </View>
                    </Button>
                  )}
                </Each>
              </View>
            </If>

            <If when={filteredOpen().length === 0 && filteredClosed().length === 0}>
              <View class="py-4 items-center">
                <Text class="text-sm text-ink-tertiary">{t("sidepane.overviewEmpty")}</Text>
              </View>
            </If>
          </Scroll>
        </View>
      </Popover>
    </If>
  );
}
