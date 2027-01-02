/**
 * PluginStoreHeader — Restrained 2-row macOS App Store header for FDBase Plugin Marketplace.
 *
 * Row 1: Title (left) + compact search input, clean `+ Add ▾` creator menu, and `···` overflow menu
 *        (refresh, local dev hot-reload, registry metadata, advanced settings links).
 * Row 2: Single channel navigation rail (`Discover`, `Modules`, `Extensions & Skills`, `Templates`,
 *        `Themes`, `Local Engines`) + subtle divider + `Installed N` pill on the right.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { MOTION, ToneIcon, ToneInput, TonePopover } from "../../ui";

export type PluginStoreTab =
  | "discover"
  | "core"
  | "extensions"
  | "template"
  | "theme"
  | "locale"
  | "harness"
  | "installed";

export interface PluginStoreHeaderProps {
  activeTab: PluginStoreTab;
  installedCount: number;
  searchDraft: string;
  searchQuery: string;
  loading: boolean;
  hotReloading: boolean;
  hotReloadStatus: string;
  addPopoverOpen: boolean;
  morePopoverOpen: boolean;
  enabledCoreCount: number;
  totalCoreCount: number;
  connectedCount: number;
  mcpCount: number;
  skillCount: number;
  deployedTemplateCount: number;
  onSelectTab: (tab: PluginStoreTab) => void;
  onSearchDraftChange: (value: string) => void;
  onSearchCommit: (value: string) => void;
  onClearSearch: () => void;
  onAddPopoverChange: (open: boolean) => void;
  onMorePopoverChange: (open: boolean) => void;
  onAddMcp: () => void;
  onAddSkill: () => void;
  onBrowseTemplates: () => void;
  onRefresh: () => void;
  onHotReload: () => void;
  onNavigateSettings: (section: "mcp" | "skills" | "harness") => void;
  onNavigateAgent: () => void;
}

interface ChannelTabItem {
  value: Exclude<PluginStoreTab, "installed">;
  label: string;
}

export function PluginStoreHeader(props: PluginStoreHeaderProps): JSX.Element {
  const channelTabs = (): ChannelTabItem[] => [
    { value: "discover", label: t("settings.plugins.tab.discover") },
    { value: "core", label: t("settings.plugins.tab.core") },
    { value: "extensions", label: t("settings.plugins.tab.extensions") },
    { value: "template", label: t("settings.plugins.tab.template") },
    { value: "theme", label: t("settings.plugins.tab.theme") },
    { value: "locale", label: t("settings.plugins.tab.locale") },
    { value: "harness", label: t("settings.plugins.tab.harness") },
  ];

  const isSearching = () => props.searchQuery.trim().length > 0;

  return (
    <View testID="plugins-store-header" class="gap-3.5">
      {/* Row 1: Title + Search + Add + Overflow */}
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
              placeholder={t("settings.plugins.searchPlaceholderCompact")}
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

          {/* Clean Add ▾ Dropdown (creation actions only) */}
          <TonePopover
            open={props.addPopoverOpen}
            placement="bottom"
            align="end"
            offset={6}
            popupClass="w-[248px] p-1.5 gap-1"
            onOpenChange={({ open }) => props.onAddPopoverChange(open)}
            trigger={
              <Button
                testID="plugins-add-btn"
                accessibilityLabel={t("common.add")}
                style={MOTION.press}
                class="min-h-8 px-3 py-1 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 active:scale-[0.98]"
              >
                <ToneIcon name="plus" size={13} class="tint-foreground" />
                <Text class="text-sm font-medium text-foreground">{t("common.add")}</Text>
                <ToneIcon name="chevron-down" size={12} class="tint-ink-secondary" />
              </Button>
            }
          >
            <Button
              testID="plugins-add-mcp"
              style={MOTION.hover}
              onPress={() => {
                props.onAddPopoverChange(false);
                props.onAddMcp();
              }}
              class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
            >
              <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
              <Text class="text-sm font-medium text-foreground truncate">
                {t("settings.plugins.addMenu.addMcp")}
              </Text>
            </Button>
            <Button
              testID="plugins-add-skill"
              style={MOTION.hover}
              onPress={() => {
                props.onAddPopoverChange(false);
                props.onAddSkill();
              }}
              class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
            >
              <ToneIcon name="sparkles" size={14} class="tint-ink-secondary" />
              <Text class="text-sm font-medium text-foreground truncate">
                {t("settings.plugins.addMenu.addSkill")}
              </Text>
            </Button>
            <View class="h-[1px] bg-border my-0.5" />
            <Button
              testID="plugins-add-browse-templates"
              style={MOTION.hover}
              onPress={() => {
                props.onAddPopoverChange(false);
                props.onBrowseTemplates();
              }}
              class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
            >
              <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
              <Text class="text-sm text-foreground truncate">
                {t("settings.plugins.addMenu.browseTemplates")}
              </Text>
            </Button>
          </TonePopover>

          {/* ··· Overflow Menu (Refresh, Local Dev Hot Reload, Registry Info, Advanced Settings) */}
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
            {/* Sync & Dev Actions */}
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
                <Text class="text-xs font-medium text-foreground">Ed25519 Verified</Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceCoreEnabled")}
                </Text>
                <Text
                  testID="plugins-source-core-count"
                  class="text-xs font-mono text-foreground tabular-nums"
                >
                  {`${props.enabledCoreCount} / ${props.totalCoreCount}`}
                </Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceConnected")}
                </Text>
                <Text class="text-xs font-mono text-foreground tabular-nums">
                  {props.connectedCount}
                </Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceMcpCount")}
                </Text>
                <Text class="text-xs font-mono text-foreground tabular-nums">
                  {props.mcpCount}
                </Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceSkillCount")}
                </Text>
                <Text class="text-xs font-mono text-foreground tabular-nums">
                  {props.skillCount}
                </Text>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {t("settings.plugins.sourceTemplateCount")}
                </Text>
                <Text class="text-xs font-mono text-foreground tabular-nums">
                  {props.deployedTemplateCount}
                </Text>
              </View>
            </View>

            <View class="h-[1px] bg-border" />

            {/* Advanced Settings Links (folded out of top bar) */}
            <View class="gap-0.5">
              <Button
                testID="plugins-link-mcp"
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onNavigateSettings("mcp");
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground truncate">{t("settings.nav.mcp")}</Text>
              </Button>
              <Button
                testID="plugins-link-skills"
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onNavigateSettings("skills");
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="sparkles" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground truncate">{t("settings.nav.skills")}</Text>
              </Button>
              <Button
                testID="plugins-link-harness"
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onNavigateSettings("harness");
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="laptop" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground truncate">{t("settings.nav.harness")}</Text>
              </Button>
              <Button
                testID="plugins-add-go-agent"
                style={MOTION.hover}
                onPress={() => {
                  props.onMorePopoverChange(false);
                  props.onNavigateAgent();
                }}
                class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-1.5 hover:bg-tint-field"
              >
                <ToneIcon name="terminal" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground truncate">
                  {t("settings.plugins.addMenu.localEngines")}
                </Text>
              </Button>
            </View>
          </TonePopover>
        </View>
      </View>

      {/* Row 2: Single Channel Rail (Discover + Channels | Installed) */}
      <View class="flex-row items-center justify-between gap-3 border-b border-border pb-3">
        <View testID="plugins-store-tabs" class="flex-row items-center gap-1 flex-wrap">
          <Each of={channelTabs()} key={(tab) => tab.value}>
            {(tab) => {
              const isSelected = () => !isSearching() && props.activeTab === tab().value;
              return (
                <Button
                  testID={`plugins-tab-${tab().value}`}
                  selected={isSelected()}
                  accessibilityLabel={tab().label}
                  style={MOTION.press}
                  onPress={() => props.onSelectTab(tab().value)}
                  class={`min-h-8 px-3.5 py-1 rounded-full items-center justify-center ${
                    isSelected()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-sm ${
                      isSelected()
                        ? "font-semibold text-foreground"
                        : "text-ink-secondary"
                    }`}
                  >
                    {tab().label}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* Quiet Installed Tab on the right end of the same rail */}
        <View class="flex-row items-center gap-2.5 shrink-0">
          <View class="w-[1px] h-4 bg-border" />
          <Button
            testID="plugins-tab-installed"
            selected={!isSearching() && props.activeTab === "installed"}
            accessibilityLabel={t("settings.plugins.tab.installed")}
            style={MOTION.press}
            onPress={() => props.onSelectTab("installed")}
            class={`min-h-8 px-3 py-1 rounded-full flex-row items-center gap-1.5 ${
              !isSearching() && props.activeTab === "installed"
                ? "bg-tint-strong"
                : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-sm ${
                !isSearching() && props.activeTab === "installed"
                  ? "font-semibold text-foreground"
                  : "text-ink-secondary"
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
