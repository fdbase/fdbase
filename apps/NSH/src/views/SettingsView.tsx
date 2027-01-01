/**
 * SettingsView — ZCode-style dedicated 2-column Settings view aligned with Tone UI v1.3:
 * - 248px sidebar: top `← Back to Workspace` button, `⌘/` fuzzy search, 4 human-friendly groups
 *   (14 items, every item with a 16px monochrome ToneIcon), and compact bottom Instance Switcher Footer.
 * - Right canvas: `max-w-[740px]` standard (`max-w-[920px]` for dense `plugins`/`approvals`),
 *   clean 24px headers, `rounded-[12px]` grouped cards, and on-demand read-only / policy-lock banners.
 * - Full backwards-compatible section ID aliasing (`providers`/`ai` -> `models`, `network` -> `general`,
 *   `harness` -> `engines`, `trust` -> `permissions`).
 */
import {
  cleanup,
  effect,
  type InputRef,
  type JSX,
  keymap,
  linkedSignal,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../lib/shortcuts";
import {
  activeRoute,
  activeRouteParams,
  activeServer,
  activeServerId,
  canonicalizeSettingsSection,
  currentUser,
  exitSettings,
  servers,
  switchServer,
} from "../lib/store";
import type { CanonicalSettingsSection, SettingsSection } from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneIcon,
  type ToneIconName,
  ToneInput,
  TonePopover,
  TonePopoverContent,
} from "../ui";
import { ApprovalsView } from "./ApprovalsView";
import {
  AppearanceSettingsPane,
  DiagnosticsSettingsPane,
} from "./settings/AppearanceAndDiagnosticsPane";
import { AudioSettingsPane } from "./settings/AudioSettingsPane";
import { ComputeSettingsPane } from "./settings/ComputeSettingsPane";
import { GeneralSettingsPane } from "./settings/GeneralSettingsPane";
import { HarnessSettingsPane } from "./settings/HarnessSettingsPane";
import { McpSettingsPane } from "./settings/McpSettingsPane";
import { ModelsSettingsPane } from "./settings/ModelsSettingsPane";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";
import { isOrgAdminRole } from "./settings/providerPresets";
import { ProviderUsageSubpane } from "./settings/ProviderUsageSubpane";
import { ServersSettingsPane } from "./settings/ServersSettingsPane";
import {
  searchSettings,
  type SettingsScopeId,
  type SettingsSearchResult,
  triggerSettingsHighlight,
} from "./settings/settingsSearchIndex";
import { SkillsSettingsPane } from "./settings/SkillsSettingsPane";
import { TrustSettingsPane } from "./settings/TrustSettingsPane";

interface SectionNavItem {
  id: CanonicalSettingsSection;
  labelKey: MessageKey;
  icon: ToneIconName;
}

interface SectionNavGroup {
  id: string;
  labelKey: MessageKey;
  items: readonly SectionNavItem[];
}

const SETTINGS_NAV_GROUPS: readonly SectionNavGroup[] = [
  {
    id: "basic",
    labelKey: "settings.group.basic",
    items: [
      { id: "general", labelKey: "settings.nav.general", icon: "sliders-horizontal" },
      { id: "appearance", labelKey: "settings.nav.appearance", icon: "palette" },
      { id: "models", labelKey: "settings.nav.models", icon: "cpu" },
    ],
  },
  {
    id: "agent",
    labelKey: "settings.group.agent",
    items: [
      { id: "plugins", labelKey: "settings.nav.plugins", icon: "blocks" },
      { id: "mcp", labelKey: "settings.nav.mcp", icon: "cable" },
      { id: "skills", labelKey: "settings.nav.skills", icon: "wand-2" },
      { id: "engines", labelKey: "settings.nav.engines", icon: "terminal" },
      { id: "permissions", labelKey: "settings.nav.permissions", icon: "shield" },
    ],
  },
  {
    id: "device",
    labelKey: "settings.group.device",
    items: [
      { id: "servers", labelKey: "settings.nav.servers", icon: "server" },
      { id: "compute", labelKey: "settings.nav.compute", icon: "laptop" },
      { id: "audio", labelKey: "settings.nav.audio", icon: "mic" },
    ],
  },
  {
    id: "system",
    labelKey: "settings.group.system",
    items: [
      { id: "usage", labelKey: "settings.nav.usage", icon: "bar-chart-3" },
      { id: "approvals", labelKey: "settings.nav.approvals", icon: "check-square" },
      { id: "diagnostics", labelKey: "settings.nav.diagnostics", icon: "activity" },
    ],
  },
];

const INSTANCE_SECTION_IDS = new Set<CanonicalSettingsSection>([
  "models",
  "plugins",
  "mcp",
  "skills",
  "servers",
  "usage",
  "approvals",
]);

const EDGE_SECTION_IDS = new Set<CanonicalSettingsSection>([
  "engines",
  "permissions",
  "compute",
  "audio",
]);

export function SettingsView(): JSX.Element {
  const activeSection = linkedSignal<CanonicalSettingsSection>(() =>
    canonicalizeSettingsSection(activeRouteParams().settingsSection),
  );

  const searchQuery = signal("");
  let searchInputRef: InputRef | null = null;

  // Trigger search highlight if route params arrived with an anchor (e.g. legacy "network" alias)
  effect(() => {
    const anchor = activeRouteParams().anchor;
    if (anchor) {
      triggerSettingsHighlight(anchor);
    }
  });

  let stopSearchKey = () => {};
  try {
    stopSearchKey = keymap.bind("mod+/", () => {
      searchInputRef?.focus();
    });
  } catch {
    // fallback safely if shortcut is reserved in headless or OS runtime
  }

  const stopEsc = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
    if (searchQuery().trim().length > 0) {
      searchQuery.set("");
      return true;
    }
    if (activeRoute() === "settings") {
      exitSettings();
      return true;
    }
    return false;
  });

  cleanup(() => {
    stopSearchKey();
    stopEsc();
  });

  const isInstanceReadOnly = () => {
    const srv = activeServer();
    return !isOrgAdminRole(currentUser().role, Boolean(srv?.isLocal));
  };

  const hasEdgePolicyLock = () => {
    const srv = activeServer();
    if (!srv || srv.isLocal) return false;
    return (
      srv.allowLocalCli === false ||
      srv.allowLocalLlm === false ||
      srv.allowComputeNode === false
    );
  };

  const scopeLabel = (scope: SettingsScopeId): string => {
    if (scope === "instance") return t("settings.scope.instance");
    if (scope === "edge") return t("settings.scope.edge");
    return t("settings.scope.app");
  };

  const searchResults = (): SettingsSearchResult[] => searchSettings(searchQuery());

  const selectSection = (section: SettingsSection, anchor?: string) => {
    animateLayout(150);
    const canonical = canonicalizeSettingsSection(section);
    activeSection.set(canonical);
    const resolvedAnchor = anchor ?? (section === "network" ? "network-proxy" : undefined);
    if (resolvedAnchor) {
      triggerSettingsHighlight(resolvedAnchor);
    }
  };

  const renderNavItem = (item: () => SectionNavItem) => {
    const selected = () => activeSection() === item().id;
    return (
      <Button
        selected={selected()}
        accessibilityLabel={t(item().labelKey)}
        testID={`settings-nav-${item().id}`}
        style={{ ...G2, ...resolveMotionStyle(MOTION.hover) }}
        onPress={() => selectSection(item().id)}
        class={`w-full h-[34px] px-2.5 rounded-[8px] flex-row items-center gap-2.5 ${
          selected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
        }`}
      >
        <ToneIcon
          name={item().icon}
          size={16}
          class={selected() ? "tint-foreground" : "tint-ink-secondary"}
        />
        <Text
          class={`text-sm truncate flex-1 ${
            selected() ? "font-medium text-foreground" : "text-foreground"
          }`}
        >
          {t(item().labelKey)}
        </Text>
      </Button>
    );
  };

  const currentServerDisplayName = () => {
    const srv = activeServer();
    if (!srv) return t("settings.diag.disconnected");
    return srv.isLocal ? t("account.localInstance") : srv.name || srv.origin;
  };

  const currentServerTag = () => {
    const srv = activeServer();
    if (!srv) return "";
    return srv.isLocal ? t("settings.scope.localTag") : t("settings.scope.remoteTag");
  };

  return (
    <View testID="settings-view" class="flex-1 bg-background flex-row min-w-0">
      {/* 248px Dedicated Settings Sidebar */}
      <View class="w-[248px] bg-sidebar border-r border-border flex-col shrink-0">
        {/* Top Return-to-Workspace & Fuzzy Search */}
        <View class="px-3 pt-3 pb-2.5 gap-2 border-b border-border">
          <Button
            testID="settings-back-btn"
            accessibilityLabel={t("settings.backToWorkspace")}
            style={{ ...G2, ...resolveMotionStyle(MOTION.hover) }}
            onPress={exitSettings}
            class="w-full h-[34px] px-2.5 rounded-[8px] flex-row items-center gap-2 hover:bg-tint-field active:scale-[0.98]"
          >
            <ToneIcon name="arrow-left" size={15} class="tint-ink-secondary" />
            <Text class="text-sm font-medium text-foreground truncate">
              {t("settings.backToWorkspace")}
            </Text>
          </Button>

          <ToneInput
            ref={(node) => {
              searchInputRef = node;
            }}
            value={searchQuery()}
            placeholder={t("settings.search.placeholder")}
            accessibilityLabel={t("settings.search.a11y")}
            testID="settings-search-input"
            prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
            suffix={
              searchQuery().trim().length > 0 ? (
                <Button
                  testID="settings-search-clear-btn"
                  accessibilityLabel={t("settings.search.clear")}
                  onPress={() => searchQuery.set("")}
                  class="h-5 w-5 items-center justify-center rounded-xs hover:bg-tint-strong"
                >
                  <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                </Button>
              ) : undefined
            }
            onCommittedChange={(val) => searchQuery.set(val)}
          />
        </View>

        {/* Grouped Navigation / Search Results */}
        <Scroll class="flex-1" contentClass="p-3 gap-[18px]">
          <If
            when={searchQuery().trim().length > 0}
            else={
              <Each of={[...SETTINGS_NAV_GROUPS]} key={(g) => g.id}>
                {(group) => (
                  <View testID={`settings-group-${group().id}`} class="gap-0.5">
                    <Text class="px-2.5 pb-1 text-xs font-medium text-ink-tertiary">
                      {t(group().labelKey)}
                    </Text>
                    <Each of={[...group().items]} key={(s) => s.id}>
                      {(item) => renderNavItem(item)}
                    </Each>
                  </View>
                )}
              </Each>
            }
          >
            <View testID="settings-search-results" class="gap-1">
              <If
                when={searchResults().length > 0}
                else={
                  <Text class="px-2.5 py-4 text-xs text-ink-tertiary">
                    {t("settings.search.noMatch")}
                  </Text>
                }
              >
                <Text class="px-2.5 pb-1 text-xs text-ink-tertiary tabular-nums">
                  {t("settings.search.resultsCount", { count: String(searchResults().length) })}
                </Text>
                <Each of={searchResults()} key={(r) => r.entry.id}>
                  {(res) => (
                    <Button
                      testID={`settings-search-hit-${res().entry.id}`}
                      style={resolveMotionStyle(MOTION.hover)}
                      onPress={() => {
                        selectSection(res().entry.section, res().entry.anchor);
                        searchQuery.set("");
                      }}
                      class="w-full px-2.5 py-1.5 rounded-[8px] flex-col items-start gap-0.5 hover:bg-tint-field"
                    >
                      <Text class="text-sm font-medium text-foreground truncate w-full">
                        {res().title}
                      </Text>
                      <Text class="text-xs text-ink-tertiary truncate w-full">
                        {`${scopeLabel(res().entry.scope)} · ${res().sectionLabel}`}
                      </Text>
                    </Button>
                  )}
                </Each>
              </If>
            </View>
          </If>
        </Scroll>

        {/* Compact Bottom Instance Scope Footer (replaces heavy top canvas banner) */}
        <View
          testID="settings-scope-footer"
          class="px-2.5 py-2.5 border-t border-border shrink-0"
        >
          <TonePopover
            placement="top"
            align="start"
            trigger={
              <Button
                testID="settings-scope-switch-trigger"
                accessibilityLabel={t("settings.scope.switchInstance")}
                style={{ ...G2, ...resolveMotionStyle(MOTION.hover) }}
                class="w-full px-2.5 py-2 rounded-[10px] hover:bg-tint-field flex-row items-center gap-2.5"
              >
                <View class="w-7 h-7 rounded-[8px] bg-tint-field items-center justify-center shrink-0">
                  <ToneIcon
                    name={activeServer()?.isLocal !== false ? "laptop" : "server"}
                    size={14}
                    class="tint-ink-secondary"
                  />
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-xs font-medium text-foreground truncate">
                      {currentServerDisplayName()}
                    </Text>
                    <If when={Boolean(currentServerTag())}>
                      <ToneBadge label={currentServerTag()} tone="neutral" />
                    </If>
                  </View>
                  <Text class="text-xs font-mono text-ink-tertiary truncate">
                    {activeServer()?.origin ?? t("settings.diag.disconnected")}
                  </Text>
                </View>
                <ToneIcon name="chevron-up" size={13} class="tint-ink-tertiary shrink-0" />
              </Button>
            }
          >
            <TonePopoverContent class="min-w-[220px]">
              <Text class="px-2.5 py-1 text-xs font-medium text-ink-tertiary">
                {t("settings.scope.instance")}
              </Text>
              <Each of={servers()} key={(s) => s.id}>
                {(srv) => (
                  <Button
                    testID={`settings-scope-server-${srv().id}`}
                    onPress={() => void switchServer(srv().id)}
                    class={`h-8 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${
                      activeServerId() === srv().id ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center gap-2 min-w-0 flex-1">
                      <ToneIcon
                        name={srv().isLocal ? "laptop" : "server"}
                        size={13}
                        class="tint-ink-secondary"
                      />
                      <Text class="text-xs text-foreground truncate">
                        {srv().isLocal ? t("account.localInstance") : srv().name}
                      </Text>
                    </View>
                    <If when={activeServerId() === srv().id}>
                      <ToneIcon name="check" size={12} class="tint-foreground" />
                    </If>
                  </Button>
                )}
              </Each>
            </TonePopoverContent>
          </TonePopover>
        </View>
      </View>

      {/* Right Content Canvas */}
      <Scroll class="flex-1 bg-background" contentClass="px-10 py-8 items-center">
        <View
          class={`w-full gap-5 ${
            activeSection() === "plugins" || activeSection() === "approvals"
              ? "max-w-[920px]"
              : "max-w-[740px]"
          }`}
        >
          {/* On-demand Read-Only Notice (only shown when active remote instance is non-admin) */}
          <If when={INSTANCE_SECTION_IDS.has(activeSection()) && isInstanceReadOnly()}>
            <View
              style={G2}
              testID="settings-instance-readonly-banner"
              class="rounded-[12px] bg-surface px-3.5 py-2.5 flex-row items-center gap-2"
            >
              <ToneIcon name="lock" size={14} class="tint-attention" />
              <Text class="text-xs text-attention flex-1">
                {t("settings.scope.instanceReadOnly")}
              </Text>
              <ToneBadge label={t("settings.mcp.toolReadOnly")} tone="warning" />
            </View>
          </If>

          {/* On-demand Enterprise Policy Lock Notice on Local Device/Engine Sections */}
          <If when={EDGE_SECTION_IDS.has(activeSection()) && hasEdgePolicyLock()}>
            <View
              style={G2}
              testID="settings-edge-policy-lock-banner"
              class="rounded-[12px] bg-warning/15 px-3.5 py-2.5 flex-row items-center gap-2"
            >
              <ToneIcon name="shield" size={14} class="tint-attention" />
              <Text class="text-xs text-attention flex-1">
                {t("settings.scope.edgePolicyLocked")}
              </Text>
            </View>
          </If>

          {/* Mounted Sections (14 canonical items) */}
          <If when={activeSection() === "general"}>
            <GeneralSettingsPane />
          </If>
          <If when={activeSection() === "appearance"}>
            <AppearanceSettingsPane />
          </If>
          <If when={activeSection() === "models"}>
            <ModelsSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "plugins"}>
            <PluginsSettingsPane />
          </If>
          <If when={activeSection() === "mcp"}>
            <McpSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "skills"}>
            <SkillsSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "engines"}>
            <HarnessSettingsPane readOnly={hasEdgePolicyLock()} />
          </If>
          <If when={activeSection() === "permissions"}>
            <TrustSettingsPane />
          </If>
          <If when={activeSection() === "servers"}>
            <ServersSettingsPane />
          </If>
          <If when={activeSection() === "compute"}>
            <ComputeSettingsPane />
          </If>
          <If when={activeSection() === "audio"}>
            <AudioSettingsPane />
          </If>
          <If when={activeSection() === "usage"}>
            <ProviderUsageSubpane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "approvals"}>
            <ApprovalsView embedded={true} />
          </If>
          <If when={activeSection() === "diagnostics"}>
            <DiagnosticsSettingsPane />
          </If>
        </View>
      </Scroll>
    </View>
  );
}
