/**
 * SettingsView — Three-Layer Scope Architecture (`ZC-30`) + Global Fuzzy Search (`ZC-27`):
 * - Group 1 (Current Instance — PG17): `providers`, `ai`, `mcp`, `skills`, `usage`, `servers`, `plugins`
 *   with compact Instance Scope Header (local portable PG17 vs remote enterprise server, quick switcher,
 *   and automatic non-OrgAdmin read-only banner + write suppression).
 * - Group 2 (Local Edge Compute): `harness`, `trust`, `compute`, `audio` (with enterprise policy lock notice).
 * - Group 3 (App Preferences): `appearance`, `diagnostics`.
 * - Top-of-sidebar `⌘/` fuzzy search bar (`settingsSearchIndex.ts`) jumping directly with 2s highlight.
 */
import { cleanup, type InputRef, type JSX, keymap, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../lib/shortcuts";
import {
  activeRouteParams,
  activeServer,
  activeServerId,
  currentUser,
  servers,
  switchServer,
} from "../lib/store";
import type { SettingsSection } from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneIcon,
  ToneInput,
  TonePopover,
  TonePopoverContent,
} from "../ui";
import { ApprovalsView } from "./ApprovalsView";
import { AiSettingsPane } from "./settings/AiSettingsPane";
import {
  AppearanceSettingsPane,
  DiagnosticsSettingsPane,
} from "./settings/AppearanceAndDiagnosticsPane";
import { AudioSettingsPane } from "./settings/AudioSettingsPane";
import { ComputeSettingsPane } from "./settings/ComputeSettingsPane";
import { FallbackChainSubpane } from "./settings/FallbackChainSubpane";
import { HarnessSettingsPane } from "./settings/HarnessSettingsPane";
import { McpSettingsPane } from "./settings/McpSettingsPane";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";
import { isOrgAdminRole } from "./settings/providerPresets";
import { ProvidersSettingsPane } from "./settings/ProvidersSettingsPane";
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
  id: SettingsSection;
  labelKey: MessageKey;
}

const INSTANCE_SECTIONS: readonly SectionNavItem[] = [
  { id: "providers", labelKey: "settings.nav.providers" },
  { id: "ai", labelKey: "settings.nav.ai" },
  { id: "mcp", labelKey: "settings.nav.mcp" },
  { id: "skills", labelKey: "settings.nav.skills" },
  { id: "usage", labelKey: "settings.nav.usage" },
  { id: "servers", labelKey: "settings.nav.servers" },
  { id: "plugins", labelKey: "settings.nav.plugins" },
  { id: "approvals", labelKey: "settings.nav.approvals" },
];

const EDGE_SECTIONS: readonly SectionNavItem[] = [
  { id: "harness", labelKey: "settings.nav.harness" },
  { id: "trust", labelKey: "settings.nav.trust" },
  { id: "compute", labelKey: "settings.nav.compute" },
  { id: "audio", labelKey: "settings.nav.audio" },
];

const APP_SECTIONS: readonly SectionNavItem[] = [
  { id: "appearance", labelKey: "settings.nav.appearance" },
  { id: "diagnostics", labelKey: "settings.nav.diagnostics" },
];

const INSTANCE_SECTION_IDS = new Set<SettingsSection>([
  "providers",
  "mcp",
  "skills",
  "usage",
  "servers",
  "network",
  "plugins",
  "approvals",
]);

const EDGE_SECTION_IDS = new Set<SettingsSection>(["harness", "trust", "compute", "audio"]);

export function SettingsView(): JSX.Element {
  const activeSection = linkedSignal<SettingsSection>(() => {
    const requested = activeRouteParams().settingsSection;
    if (requested === "network") return "servers";
    return requested ?? "providers";
  });

  const searchQuery = signal("");
  let searchInputRef: InputRef | null = null;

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
    activeSection.set(section === "network" ? "servers" : section);
    if (anchor) {
      triggerSettingsHighlight(anchor);
    }
  };

  const renderNavItem = (item: () => SectionNavItem) => {
    const selected = () => activeSection() === item().id;
    return (
      <Button
        selected={selected()}
        accessibilityLabel={t(item().labelKey)}
        testID={`settings-nav-${item().id}`}
        style={resolveMotionStyle(MOTION.hover)}
        onPress={() => selectSection(item().id)}
        class={`w-full h-8 px-2.5 rounded-[8px] flex-row items-center ${selected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
      >
        <Text
          class={`text-sm ${selected() ? "font-medium text-foreground" : "text-foreground"}`}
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

  return (
    <View testID="settings-view" class="flex-1 bg-background flex-row min-w-0">
      {/* 224px Three-Layer Scoped Settings Sidebar */}
      <View class="w-[224px] bg-sidebar border-r border-border flex-col shrink-0">
        {/* Global Fuzzy Search (`⌘/`, ZC-27) */}
        <View class="px-3 pt-3 pb-2 border-b border-border">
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

        <Scroll class="flex-1" contentClass="p-3 gap-4">
          <If
            when={searchQuery().trim().length > 0}
            else={
              <>
                {/* Layer 1: Current Instance (PG17) */}
                <View testID="settings-group-instance" class="gap-0.5">
                  <View class="px-2.5 pb-1 flex-row items-center justify-between gap-1">
                    <Text class="text-xs font-medium text-ink-tertiary">
                      {t("settings.scope.instance")}
                    </Text>
                    <Text class="text-xs text-ink-tertiary truncate max-w-[100px]">
                      {currentServerDisplayName()}
                    </Text>
                  </View>
                  <Each of={[...INSTANCE_SECTIONS]} key={(s) => s.id}>
                    {(item) => renderNavItem(item)}
                  </Each>
                </View>

                {/* Layer 2: Local Edge Compute */}
                <View testID="settings-group-edge" class="gap-0.5">
                  <Text class="px-2.5 pb-1 text-xs font-medium text-ink-tertiary">
                    {t("settings.scope.edge")}
                  </Text>
                  <Each of={[...EDGE_SECTIONS]} key={(s) => s.id}>
                    {(item) => renderNavItem(item)}
                  </Each>
                </View>

                {/* Layer 3: App Preferences */}
                <View testID="settings-group-app" class="gap-0.5">
                  <Text class="px-2.5 pb-1 text-xs font-medium text-ink-tertiary">
                    {t("settings.scope.app")}
                  </Text>
                  <Each of={[...APP_SECTIONS]} key={(s) => s.id}>
                    {(item) => renderNavItem(item)}
                  </Each>
                </View>
              </>
            }
          >
            {/* Fuzzy Search Results */}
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
      </View>

      {/* Right Content Canvas */}
      <Scroll class="flex-1 bg-background" contentClass="px-10 py-8 items-center">
        <View
          class={`w-full gap-5 ${
            activeSection() === "plugins" || activeSection() === "approvals"
              ? "max-w-[980px]"
              : activeSection() === "ai"
                ? "max-w-[780px]"
                : "max-w-[760px]"
          }`}
        >
          {/* Compact Instance Scope Header (`ZC-30`) on all Instance-scoped sections */}
          <If when={INSTANCE_SECTION_IDS.has(activeSection())}>
            <View
              style={G2}
              testID="settings-instance-scope-header"
              class="rounded-[12px] bg-surface px-3.5 py-2.5 gap-2"
            >
              <View class="flex-row items-center justify-between gap-3 flex-wrap">
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <ToneIcon
                    name={activeServer()?.isLocal ? "laptop" : "globe"}
                    size={14}
                    class="tint-ink-secondary"
                  />
                  <Text class="text-xs font-medium text-foreground truncate">
                    {t("settings.scope.currentServerBadge", {
                      name: currentServerDisplayName(),
                    })}
                  </Text>
                  <If when={Boolean(activeServer()?.origin)}>
                    <Text class="text-xs font-mono text-ink-tertiary truncate">
                      {activeServer()?.origin ?? ""}
                    </Text>
                  </If>
                </View>

                <View class="flex-row items-center gap-2 shrink-0">
                  <If when={isInstanceReadOnly()}>
                    <ToneBadge label={t("settings.mcp.toolReadOnly")} tone="warning" />
                  </If>
                  <If when={servers().length > 1}>
                    <TonePopover
                      placement="bottom"
                      align="end"
                      trigger={
                        <Button
                          testID="settings-scope-switch-trigger"
                          accessibilityLabel={t("settings.servers.switch")}
                          style={resolveMotionStyle(MOTION.press)}
                          class="h-7 px-2 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
                        >
                          <Text class="text-xs font-medium text-foreground">
                            {t("settings.servers.switch")}
                          </Text>
                          <ToneIcon name="chevron-down" size={12} class="tint-ink-tertiary" />
                        </Button>
                      }
                    >
                      <TonePopoverContent class="min-w-[200px]">
                        <Each of={servers()} key={(s) => s.id}>
                          {(srv) => (
                            <Button
                              testID={`settings-scope-server-${srv().id}`}
                              onPress={() => void switchServer(srv().id)}
                              class={`h-8 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${activeServerId() === srv().id ? "bg-tint-strong" : "hover:bg-tint-field"}`}
                            >
                              <Text class="text-xs text-foreground truncate">
                                {srv().isLocal ? t("account.localInstance") : srv().name}
                              </Text>
                              <If when={activeServerId() === srv().id}>
                                <ToneIcon name="check" size={12} class="tint-cobalt" />
                              </If>
                            </Button>
                          )}
                        </Each>
                      </TonePopoverContent>
                    </TonePopover>
                  </If>
                </View>
              </View>

              <If when={isInstanceReadOnly()}>
                <View testID="settings-instance-readonly-banner" class="flex-row items-center gap-1.5">
                  <ToneIcon name="lock" size={12} class="tint-attention" />
                  <Text class="text-xs text-attention">
                    {t("settings.scope.instanceReadOnly")}
                  </Text>
                </View>
              </If>
            </View>
          </If>

          {/* Enterprise Policy Lock Notice on Local Edge Sections (`ZC-30`) */}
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

          {/* Mounted Sections */}
          <If when={activeSection() === "providers"}>
            <ProvidersSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "mcp"}>
            <McpSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "skills"}>
            <SkillsSettingsPane readOnly={isInstanceReadOnly()} />
          </If>
          <If when={activeSection() === "usage"}>
            <View class="gap-6">
              <ProviderUsageSubpane readOnly={isInstanceReadOnly()} />
              <FallbackChainSubpane readOnly={false} />
            </View>
          </If>
          <If when={activeSection() === "ai"}>
            <AiSettingsPane />
          </If>
          <If when={activeSection() === "servers"}>
            <ServersSettingsPane />
          </If>
          <If when={activeSection() === "plugins"}>
            <PluginsSettingsPane />
          </If>
          <If when={activeSection() === "approvals"}>
            <ApprovalsView embedded={true} />
          </If>
          <If when={activeSection() === "harness"}>
            <HarnessSettingsPane readOnly={hasEdgePolicyLock()} />
          </If>
          <If when={activeSection() === "trust"}>
            <TrustSettingsPane />
          </If>
          <If when={activeSection() === "compute"}>
            <ComputeSettingsPane />
          </If>
          <If when={activeSection() === "audio"}>
            <AudioSettingsPane />
          </If>
          <If when={activeSection() === "appearance"}>
            <AppearanceSettingsPane />
          </If>
          <If when={activeSection() === "diagnostics"}>
            <DiagnosticsSettingsPane />
          </If>
        </View>
      </Scroll>
    </View>
  );
}
