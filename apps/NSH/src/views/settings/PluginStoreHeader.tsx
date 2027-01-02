/**
 * PluginStoreHeader — Minimal 2-row VS Code-inspired unified header for FDBase Plugin Marketplace.
 *
 * Row 1: Title (left) + compact search input + `···` overflow menu (refresh, hot-reload, import
 *        language pack, registry metadata).
 * Row 2: Unified category filter rail (`All`, `Core Modules`, `Extensions`, `Themes`, `Language Packs`)
 *        + subtle divider + `Installed N` pill on the right.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { MOTION, ToneIcon, ToneInput, TonePopover } from "../../ui";

export type PluginStoreTab = "all" | "core" | "plugin" | "theme" | "locale" | "installed";

export interface PluginStoreHeaderProps {
  activeTab: PluginStoreTab;
  installedCount: number;
  searchDraft: string;
  searchQuery: string;
  loading: boolean;
  hotReloading: boolean;
  hotReloadStatus: string;
  importingLocale: boolean;
  morePopoverOpen: boolean;
  onSelectTab: (tab: PluginStoreTab) => void;
  onSearchDraftChange: (value: string) => void;
  onSearchCommit: (value: string) => void;
  onClearSearch: () => void;
  onMorePopoverChange: (open: boolean) => void;
  onRefresh: () => void;
  onHotReload: () => void;
  onImportLocale: () => void;
}

interface ChannelTabItem {
  value: Exclude<PluginStoreTab, "installed">;
  label: string;
}

export function PluginStoreHeader(props: PluginStoreHeaderProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const channelTabs = (): ChannelTabItem[] => [
    { value: "all", label: t("settings.plugins.tab.all") },
    { value: "core", label: t("settings.plugins.tab.core") },
    { value: "plugin", label: t("settings.plugins.tab.plugin") },
    { value: "theme", label: t("settings.plugins.tab.theme") },
    { value: "locale", label: t("settings.plugins.tab.locale") },
  ];

  const isSearching = () => props.searchQuery.trim().length > 0;

  return (
    <View testID="plugins-store-header" class="gap-3.5">
      {/* Row 1: Title + Search + Overflow Menu */}
      <View class="flex-row items-center justify-between gap-4">
        <Text class="text-2xl font-semibold text-foreground shrink-0">
          {t("settings.plugins.storeTitle")}
        </Text>

        <View class="flex-row items-center gap-2 shrink-0">
          {/* Compact Search Input */}
          <View class="w-[268px] shrink-0">
            <ToneInput
              value={props.searchDraft}
              testID="plugins-store-search"
              placeholder={isZh() ? "搜索插件…" : "Search plugins..."}
              class="rounded-md border border-border bg-transparent"
              prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
              suffix={
                <If when={props.searchDraft.length > 0}>
                  <Button
                    testID="plugins-store-search-clear"
                    accessibilityLabel={t("settings.plugins.clearSearch")}
                    onPress={() => props.onClearSearch()}
                    class="h-5 w-5 rounded-full items-center justify-center bg-transparent hover:bg-tint-strong"
                  >
                    <ToneIcon name="x" size={12} class="tint-ink-secondary" />
                  </Button>
                </If>
              }
              onChange={(val) => props.onSearchDraftChange(val)}
              onCommittedChange={(val) => props.onSearchCommit(val)}
            />
          </View>

          {/* ··· Overflow Menu (Refresh, Local Dev Hot Reload, Import Language Pack, Registry Info) */}
          <TonePopover
            open={props.morePopoverOpen}
            placement="bottom"
            align="end"
            offset={6}
            popupClass="w-[288px] p-2 gap-1.5"
            onOpenChange={({ open }) => props.onMorePopoverChange(open)}
            trigger={
              <Button
                testID="plugins-more-btn"
                accessibilityLabel={t("settings.plugins.moreActions")}
                style={MOTION.press}
                class="h-8 w-8 items-center justify-center rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
              >
                <ToneIcon name="more-horizontal" size={15} class="tint-foreground" />
              </Button>
            }
          >
            <View class="gap-0.5">
              <Button
                testID="plugins-refresh-btn"
                disabled={props.loading}
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onRefresh();
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground">{t("common.refresh")}</Text>
              </Button>

              <Button
                testID="plugins-hot-reload-btn"
                disabled={props.hotReloading}
                style={MOTION.hover}
                onPress={() => props.onHotReload()}
                class="w-full flex-row items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <ToneIcon name="zap" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground truncate">
                    {props.hotReloading
                      ? t("settings.plugins.hotReloading")
                      : t("settings.plugins.hotReloadLocal")}
                  </Text>
                </View>
              </Button>

              <Button
                testID="plugins-locale-import-btn"
                disabled={props.importingLocale}
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onImportLocale();
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="upload" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground truncate">
                  {isZh() ? "从本地导入语言包…" : "Import Language Pack…"}
                </Text>
              </Button>

              <If when={props.hotReloadStatus.length > 0}>
                <Text
                  testID="plugins-hot-reload-status"
                  class="text-xs font-mono text-ink-tertiary px-2.5 pt-0.5"
                >
                  {props.hotReloadStatus}
                </Text>
              </If>
            </View>

            <View class="h-[1px] bg-border" />

            {/* Registry Source Metadata */}
            <View class="px-2.5 py-1 gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-ink-tertiary">
                  {t("settings.plugins.sourceTitle")}
                </Text>
                <Text class="text-xs font-mono text-foreground">registry.fdbase.com</Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceSignature")}
                </Text>
                <Text class="text-xs font-mono text-ink-secondary">Ed25519</Text>
              </View>
            </View>
          </TonePopover>
        </View>
      </View>

      {/* Row 2: Unified Category Filter Rail + Right-Aligned Installed Pill */}
      <View
        testID="plugins-channel-rail"
        class="flex-row items-center justify-between gap-3 pb-2.5 border-b border-border"
      >
        <View class="flex-row items-center gap-1 flex-wrap flex-1 min-w-0">
          <Each of={channelTabs()} key={(tab) => tab.value}>
            {(tab) => {
              const active = () => !isSearching() && props.activeTab === tab().value;
              return (
                <Button
                  testID={`plugins-tab-${tab().value}`}
                  accessibilityLabel={tab().label}
                  style={MOTION.press}
                  onPress={() => props.onSelectTab(tab().value)}
                  class={`min-h-8 px-3 py-1 rounded-full items-center justify-center active:scale-[0.98] ${
                    active() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-sm ${
                      active() ? "font-semibold text-foreground" : "font-medium text-ink-secondary"
                    }`}
                  >
                    {tab().label}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* Subtle divider + Installed N entry */}
        <View class="flex-row items-center gap-2 shrink-0">
          <View class="w-[1px] h-4 bg-border" />
          <Button
            testID="plugins-tab-installed"
            accessibilityLabel={t("settings.plugins.tab.installed")}
            style={MOTION.press}
            onPress={() => props.onSelectTab("installed")}
            class={`min-h-8 px-3 py-1 rounded-full flex-row items-center gap-1.5 active:scale-[0.98] ${
              !isSearching() && props.activeTab === "installed"
                ? "bg-tint-strong"
                : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-sm ${
                !isSearching() && props.activeTab === "installed"
                  ? "font-semibold text-foreground"
                  : "font-medium text-ink-secondary"
              }`}
            >
              {t("settings.plugins.tab.installed")}
            </Text>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {props.installedCount}
            </Text>
          </Button>
        </View>
      </View>
    </View>
  );
}
