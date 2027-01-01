/**
 * SettingsView — ZC-30 Three-Layer Orthogonal Scope Architecture & ZC-27 Global Fuzzy Search (`⌘/`):
 * - Layer 1: Current Instance (dynamic instance name): `ai` (Models & Providers) / `plugins` (Plugins, MCP & Skills) / `servers` (Servers & Proxy)
 * - Layer 2: Local Edge (cross-instance `0600`): `harness` / `trust` / `compute` / `diagnostics`
 * - Layer 3: App Preferences: `appearance` / `audio`
 * - Global fuzzy search bar (`⌘/`) with instant jump and 2s target highlight
 */
import { type JSX, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, resolvedLocale, t } from "../lib/i18n";
import { activeRouteParams, activeServer } from "../lib/store";
import { G2, ToneIcon, ToneInput } from "../ui";
import { AGENT_MOTION, animateAgentLayout } from "./agent/motionPresets";
import { AiSettingsPane } from "./settings/AiSettingsPane";
import {
  AppearanceSettingsPane,
  DiagnosticsSettingsPane,
} from "./settings/AppearanceAndDiagnosticsPane";
import { AudioSettingsPane } from "./settings/AudioSettingsPane";
import { ComputeSettingsPane } from "./settings/ComputeSettingsPane";
import { HarnessSettingsPane } from "./settings/HarnessSettingsPane";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";
import { ServersSettingsPane } from "./settings/ServersSettingsPane";
import { st } from "./settings/settingsI18n";
import {
  type ExtendedSettingsSection,
  searchSettingsIndex,
  type SettingsSearchEntry,
  triggerSettingHighlight,
} from "./settings/settingsSearchIndex";
import { TrustSettingsPane } from "./settings/TrustSettingsPane";

interface SectionNavItem {
  id: ExtendedSettingsSection;
  labelKey?: MessageKey;
  customLabel?: () => string;
}

const INSTANCE_SECTIONS: SectionNavItem[] = [
  { id: "ai", labelKey: "settings.nav.ai" },
  { id: "plugins", labelKey: "settings.nav.plugins" },
  { id: "servers", labelKey: "settings.nav.servers" },
];

const EDGE_SECTIONS: SectionNavItem[] = [
  { id: "harness", customLabel: () => st("scope.nav.harness") },
  { id: "trust", labelKey: "settings.nav.trust" },
  { id: "compute", labelKey: "settings.nav.compute" },
  { id: "diagnostics", labelKey: "settings.nav.diagnostics" },
];

const PREFS_SECTIONS: SectionNavItem[] = [
  { id: "appearance", labelKey: "settings.nav.appearance" },
  { id: "audio", labelKey: "settings.nav.audio" },
];

function resolveInitialSection(raw?: string): ExtendedSettingsSection {
  if (!raw) return "appearance";
  if (raw === "providers") return "ai";
  if (
    raw === "ai" ||
    raw === "plugins" ||
    raw === "servers" ||
    raw === "harness" ||
    raw === "trust" ||
    raw === "compute" ||
    raw === "diagnostics" ||
    raw === "appearance" ||
    raw === "audio"
  ) {
    return raw;
  }
  return "appearance";
}

export function SettingsView(): JSX.Element {
  const activeSection = linkedSignal<ExtendedSettingsSection>(() =>
    resolveInitialSection(activeRouteParams().settingsSection),
  );
  const searchQuery = signal("");

  const searchResults = () => searchSettingsIndex(searchQuery());

  const instanceGroupHeader = (): string => {
    const srvName = activeServer()?.name?.trim();
    return srvName
      ? `${st("scope.group.instance")} · ${srvName}`
      : st("scope.group.instance");
  };

  const handleJumpToSearchEntry = (entry: SettingsSearchEntry) => {
    animateAgentLayout(160);
    activeSection.set(entry.section);
    searchQuery.set("");
    triggerSettingHighlight(entry.anchorId, 2000);
  };

  const renderNavItem = (item: () => SectionNavItem) => {
    const selected = () => activeSection() === item().id;
    const label = () =>
      item().labelKey ? t(item().labelKey!) : (item().customLabel?.() ?? item().id);

    return (
      <Button
        selected={selected()}
        accessibilityLabel={label()}
        testID={`settings-nav-${item().id}`}
        style={AGENT_MOTION.hover}
        onPress={() => {
          animateAgentLayout(160);
          activeSection.set(item().id);
        }}
        class={`w-full h-8 px-2.5 rounded-[8px] flex-row items-center ${selected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
      >
        <Text
          class={`text-sm truncate ${selected() ? "font-medium text-foreground" : "text-foreground"}`}
        >
          {label()}
        </Text>
      </Button>
    );
  };

  return (
    <View testID="settings-view" class="flex-1 bg-background flex-row min-w-0">
      {/* 220px Three-Layer Orthogonal Scope Sidebar */}
      <View class="w-[220px] bg-sidebar border-r border-border flex-col shrink-0">
        {/* Global Fuzzy Search Bar (⌘/) */}
        <View class="px-3 pt-3 pb-1 gap-1.5">
          <ToneInput
            value={searchQuery()}
            placeholder={st("search.placeholder")}
            testID="settings-global-search"
            prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
            suffix={
              <If when={searchQuery().length > 0}>
                <Button
                  testID="settings-global-search-clear"
                  accessibilityLabel={st("search.clear")}
                  onPress={() => searchQuery.set("")}
                  class="h-5 w-5 rounded-full items-center justify-center bg-transparent hover:bg-tint-strong"
                >
                  <ToneIcon name="x" size={12} class="tint-ink-secondary" />
                </Button>
              </If>
            }
            onChange={(val) => searchQuery.set(val)}
            onSubmit={() => {
              const first = searchResults()[0];
              if (first) handleJumpToSearchEntry(first.entry);
            }}
          />

          <If when={searchQuery().trim().length > 0}>
            <View
              style={G2}
              testID="settings-search-results"
              class="rounded-[10px] bg-panel border border-outline p-1 gap-0.5"
            >
              <If
                when={searchResults().length > 0}
                else={
                  <View class="px-2.5 py-2">
                    <Text class="text-xs text-ink-tertiary">{st("search.empty")}</Text>
                  </View>
                }
              >
                <Each of={searchResults()} key={(m) => m.entry.id}>
                  {(match) => (
                    <Button
                      testID={`settings-search-hit-${match().entry.id}`}
                      style={AGENT_MOTION.hover}
                      onPress={() => handleJumpToSearchEntry(match().entry)}
                      class="w-full px-2.5 py-1.5 rounded-[7px] flex-col items-start hover:bg-tint-field"
                    >
                      <Text class="text-xs font-medium text-foreground truncate">
                        {resolvedLocale() === "en"
                          ? match().entry.titleEn
                          : match().entry.titleZh}
                      </Text>
                      <Text class="text-xs text-ink-tertiary">
                        {match().entry.group === "instance"
                          ? st("scope.group.instance")
                          : match().entry.group === "edge"
                            ? st("scope.group.edge")
                            : st("scope.group.prefs")}
                      </Text>
                    </Button>
                  )}
                </Each>
              </If>
            </View>
          </If>
        </View>

        <Scroll class="flex-1" contentClass="p-3 gap-4">
          {/* Layer 1: Current Instance */}
          <View class="gap-0.5" testID="settings-group-instance">
            <Text class="px-2.5 pb-1 text-xs text-ink-tertiary truncate">
              {instanceGroupHeader()}
            </Text>
            <Each of={INSTANCE_SECTIONS} key={(s) => s.id}>
              {(item) => renderNavItem(item)}
            </Each>
          </View>

          {/* Layer 2: Local Edge (cross-instance 0600) */}
          <View class="gap-0.5" testID="settings-group-edge">
            <Text class="px-2.5 pb-1 text-xs text-ink-tertiary">
              {st("scope.group.edge")}
            </Text>
            <Each of={EDGE_SECTIONS} key={(s) => s.id}>
              {(item) => renderNavItem(item)}
            </Each>
          </View>

          {/* Layer 3: App Preferences */}
          <View class="gap-0.5" testID="settings-group-prefs">
            <Text class="px-2.5 pb-1 text-xs text-ink-tertiary">
              {st("scope.group.prefs")}
            </Text>
            <Each of={PREFS_SECTIONS} key={(s) => s.id}>
              {(item) => renderNavItem(item)}
            </Each>
          </View>
        </Scroll>
      </View>

      {/* Right Content Canvas */}
      <Scroll class="flex-1 bg-background" contentClass="px-10 py-8 items-center">
        <View
          class={`w-full ${
            activeSection() === "plugins"
              ? "max-w-[980px]"
              : activeSection() === "ai"
                ? "max-w-[820px]"
                : "max-w-[740px]"
          }`}
        >
          <If when={activeSection() === "appearance"}>
            <AppearanceSettingsPane />
          </If>
          <If when={activeSection() === "ai"}>
            <AiSettingsPane
              onOpenLocalHarness={() => {
                animateAgentLayout(160);
                activeSection.set("harness");
              }}
            />
          </If>
          <If when={activeSection() === "servers"}>
            <ServersSettingsPane />
          </If>
          <If when={activeSection() === "plugins"}>
            <PluginsSettingsPane
              onOpenLocalHarness={() => {
                animateAgentLayout(160);
                activeSection.set("harness");
              }}
            />
          </If>
          <If when={activeSection() === "harness"}>
            <HarnessSettingsPane />
          </If>
          <If when={activeSection() === "trust"}>
            <TrustSettingsPane />
          </If>
          <If when={activeSection() === "audio"}>
            <AudioSettingsPane />
          </If>
          <If when={activeSection() === "compute"}>
            <ComputeSettingsPane />
          </If>
          <If when={activeSection() === "diagnostics"}>
            <DiagnosticsSettingsPane />
          </If>
        </View>
      </Scroll>
    </View>
  );
}
