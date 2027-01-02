/**
 * SidePaneNewTabLauncher — Minimal Antigravity/Codex-grade New Tab page (`docs/design/side-pane.md` §3).
 *
 * Strictly limited to 3 restrained sections (ZERO plugin-store wall, ZERO un-installed plugin ads):
 * 1. Centered unified search input aggregating enabled Space docs/tables/files/events/meetings + local files.
 * 2. Single-row `打开` with up to 4 G² rounded cards (`对话` / `文件` / `变更` / `终端`) + top-right `...` overflow popover.
 * 3. `推荐` section (up to 4 live contextual items; completely hidden when empty).
 */
import { cleanup, computed, effect, type JSX, type Placement, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { activeSpaceId, openDeepLink } from "../../lib/store";
import { G2, MOTION, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import { directionalPopoverClasses } from "../shellHelpers";
import {
  collectSidePaneRecommendations,
  getOverflowLauncherItems,
  getPrimaryLauncherItems,
  isSidePanePluginEffectiveEnabled,
} from "./sidePaneRegistry";
import {
  loadSidePaneSearchCatalog,
  type SearchableResourceItem,
} from "./sidePaneSearchCatalog";
import type { SidePaneRecommendationItem, SidePaneTabDescriptor } from "./sidePaneTypes";

export interface SidePaneNewTabLauncherProps {
  onLaunchTab: (descriptor: SidePaneTabDescriptor) => void;
  testID?: string;
}

function isUrlLike(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("fdb://")
  );
}

export function SidePaneNewTabLauncher(props: SidePaneNewTabLauncherProps): JSX.Element {
  const query = signal("");
  const overflowOpen = signal(false);
  const overflowPlacement = signal<Placement>("bottom");
  const catalogItems = signal<SearchableResourceItem[]>([]);
  const liveRecommendations = signal<SidePaneRecommendationItem[]>([]);
  const selectedIndex = signal(0);

  let disposed = false;
  let loadSeq = 0;

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
    if (!overflowOpen()) return false;
    overflowOpen.set(false);
    return true;
  });
  cleanup(() => {
    disposed = true;
    unregisterEsc();
  });

  // Load searchable resources & live workspace recommendations gated by enabled plugins
  effect(() => {
    const spaceId = activeSpaceId();
    // Subscribe reactively to plugin state changes
    void isSidePanePluginEffectiveEnabled("core.workspace");
    void isSidePanePluginEffectiveEnabled("core.tables");
    void isSidePanePluginEffectiveEnabled("core.calendar");
    void isSidePanePluginEffectiveEnabled("core.meetings");
    void isSidePanePluginEffectiveEnabled("core.agent.harness", true);

    const seq = ++loadSeq;
    void loadSidePaneSearchCatalog(spaceId).then((snap) => {
      if (disposed || seq !== loadSeq) return;
      catalogItems.set(snap.resources);
      liveRecommendations.set(snap.recommendations);
    });
  });

  const primaryCards = computed(() => getPrimaryLauncherItems());
  const overflowItems = computed(() => getOverflowLauncherItems());

  const mergedRecommendations = computed<SidePaneRecommendationItem[]>(() => {
    const providerItems = collectSidePaneRecommendations(4);
    const seen = new Set(providerItems.map((i) => i.descriptor.key));
    const combined = [...providerItems];
    for (const item of liveRecommendations()) {
      if (seen.has(item.descriptor.key)) continue;
      seen.add(item.descriptor.key);
      combined.push(item);
    }
    return combined.sort((a, b) => a.priority - b.priority).slice(0, 4);
  });

  const searchResults = computed<SearchableResourceItem[]>(() => {
    const q = query().trim().toLowerCase();
    if (!q) return [];
    return catalogItems()
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          (item.subtitle ?? "").toLowerCase().includes(q),
      )
      .slice(0, 8);
  });

  const handleSubmitSearch = () => {
    const raw = query().trim();
    if (!raw) return;
    const hits = searchResults();
    if (hits.length > 0) {
      const target = hits[Math.min(selectedIndex(), hits.length - 1)] ?? hits[0];
      props.onLaunchTab(target.descriptor);
      return;
    }
    if (isUrlLike(raw)) {
      if (raw.toLowerCase().startsWith("fdb://")) {
        openDeepLink(raw);
        return;
      }
      props.onLaunchTab({
        key: `url:${raw}`,
        kind: "plugin_view",
        title: raw.replace(/^https?:\/\//i, "").slice(0, 32),
        subtitle: raw,
        icon: "globe",
        scope: "workspace",
        uri: raw,
        meta: { url: raw },
      });
    }
  };

  const overflowAnimClass = () => directionalPopoverClasses(overflowPlacement());

  return (
    <Scroll
      testID={props.testID ?? "sidepane-new-tab-launcher"}
      class="flex-1 bg-background"
      contentClass="px-6 py-8 items-center"
    >
      <View class="w-full max-w-[520px] gap-6">
        {/* 1. Unified Search Input (calm resting field; subtle border focus only when focused) */}
        <View class="gap-2">
          <ToneInput
            value={query()}
            subtleFocus={true}
            prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary shrink-0" />}
            placeholder={t("sidepane.newTab.searchPlaceholder")}
            testID="sidepane-newtab-search-input"
            onChange={(v) => {
              query.set(v);
              selectedIndex.set(0);
            }}
            onSubmit={handleSubmitSearch}
          />

          <If when={query().trim().length > 0}>
            <View
              testID="sidepane-newtab-search-results"
              style={G2}
              class="rounded-[12px] bg-surface p-1.5 gap-0.5"
            >
              <If when={searchResults().length > 0}>
                <Each of={searchResults()} key={(item) => item.id}>
                  {(item, idx) => (
                    <Button
                      testID={`sidepane-search-hit-${item().id}`}
                      style={MOTION.hover}
                      onPress={() => props.onLaunchTab(item().descriptor)}
                      class={`w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field ${
                        idx() === selectedIndex() ? "bg-tint-field" : ""
                      }`}
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <ToneIcon name={item().icon} size={14} class="tint-ink-secondary shrink-0" />
                        <Text class="text-base text-foreground truncate">{item().title}</Text>
                      </View>
                      <If when={Boolean(item().subtitle)}>
                        <Text class="text-sm text-ink-tertiary truncate max-w-[140px]">
                          {item().subtitle}
                        </Text>
                      </If>
                    </Button>
                  )}
                </Each>
              </If>
              <If when={searchResults().length === 0 && isUrlLike(query())}>
                <Button
                  testID="sidepane-search-open-url"
                  style={MOTION.hover}
                  onPress={handleSubmitSearch}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field"
                >
                  <ToneIcon name="globe" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">
                    {`${t("sidepane.newTab.openUrlAction")}: ${query().trim()}`}
                  </Text>
                </Button>
              </If>
              <If when={searchResults().length === 0 && !isUrlLike(query())}>
                <View class="px-3 py-3 items-center">
                  <Text class="text-xs text-ink-tertiary">{t("sidepane.newTab.searchEmpty")}</Text>
                </View>
              </If>
            </View>
          </If>
        </View>

        {/* 2. Single-row `打开` (up to 4 cards) + top-right `...` overflow popover */}
        <If when={primaryCards().length > 0 || overflowItems().length > 0}>
          <View testID="sidepane-newtab-open-section" class="gap-2.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs font-medium text-ink-tertiary">
                {t("sidepane.newTab.openSection")}
              </Text>
              <If when={overflowItems().length > 0}>
                <Popover
                  open={overflowOpen()}
                  placement="bottom"
                  align="end"
                  offset={6}
                  popupStyle={MOTION.popover}
                  popupStartingClass={overflowAnimClass()}
                  popupEndingClass={overflowAnimClass()}
                  popupClass="w-[220px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
                  onPosition={({ placement: next }) => overflowPlacement.set(next)}
                  onOpenChange={({ open: next }) => overflowOpen.set(next)}
                  trigger={
                    <Button
                      testID="sidepane-newtab-overflow-trigger"
                      accessibilityLabel={t("sidepane.newTab.moreTools")}
                      tooltip={<ToneTooltip label={t("sidepane.newTab.moreTools")} placement="bottom" />}
                      style={MOTION.press}
                      class={`h-6 w-6 items-center justify-center rounded-[6px] hover:bg-tint-field active:scale-[0.95] ${
                        overflowOpen() ? "bg-tint-strong" : ""
                      }`}
                    >
                      <ToneIcon name="more-horizontal" size={14} class="tint-ink-secondary" />
                    </Button>
                  }
                >
                  <View testID="sidepane-newtab-overflow-menu" class="gap-0.5">
                    <Each of={overflowItems()} key={(item) => item.id}>
                      {(item) => (
                        <Button
                          testID={`sidepane-overflow-item-${item().id}`}
                          style={MOTION.hover}
                          onPress={() => {
                            overflowOpen.set(false);
                            props.onLaunchTab(item().createDescriptor());
                          }}
                          class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                        >
                          <ToneIcon name={item().icon} size={14} class="tint-ink-secondary shrink-0" />
                          <Text class="text-base text-foreground truncate">{item().label()}</Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </Popover>
              </If>
            </View>

            <View testID="sidepane-newtab-primary-row" class="flex-row gap-2.5">
              <Each of={primaryCards()} key={(item) => item.id}>
                {(item) => (
                  <Button
                    testID={`sidepane-launcher-card-${item().id}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => props.onLaunchTab(item().createDescriptor())}
                    class="flex-1 min-w-0 rounded-[12px] bg-surface hover:bg-tint-field active:scale-[0.98] px-3 py-3.5 flex-col items-start gap-2"
                  >
                    <ToneIcon name={item().icon} size={16} class="tint-foreground" />
                    <Text class="text-base font-medium text-foreground truncate">
                      {item().label()}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* 3. Live Contextual `推荐` Section (completely hidden when empty) */}
        <If when={mergedRecommendations().length > 0}>
          <View testID="sidepane-newtab-recommendations" class="gap-2">
            <Text class="text-xs font-medium text-ink-tertiary">
              {t("sidepane.newTab.recommendedSection")}
            </Text>
            <View class="gap-1.5">
              <Each of={mergedRecommendations()} key={(item) => item.id}>
                {(item) => (
                  <Button
                    testID={`sidepane-recommend-${item().id}`}
                    style={{ ...G2, ...MOTION.hover }}
                    onPress={() => props.onLaunchTab(item().descriptor)}
                    class="w-full flex-row items-center justify-between gap-3 rounded-[10px] bg-surface hover:bg-tint-field px-3 py-2.5"
                  >
                    <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
                      <ToneIcon name={item().icon} size={14} class="tint-ink-secondary shrink-0" />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-base text-foreground truncate">{item().title}</Text>
                        <If when={Boolean(item().subtitle)}>
                          <Text class="text-sm text-ink-tertiary truncate">{item().subtitle}</Text>
                        </If>
                      </View>
                    </View>
                    <If when={Boolean(item().badge)}>
                      <Text class="text-xs font-mono text-ink-secondary tabular-nums shrink-0">
                        {item().badge}
                      </Text>
                    </If>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
