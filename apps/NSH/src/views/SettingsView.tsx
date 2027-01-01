/**
 * SettingsView — Codync / macOS-aligned Settings:
 * - Left 200px sidebar with single-line 32px items grouped under `通用` & `本机` (zero hints)
 * - Right canvas (`max-w-[720px]` / `max-w-[780px]` for AI / `max-w-[980px]` for Plugins) with conditionally mounted `<If>` sections
 */
import { type JSX, linkedSignal, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { activeRouteParams } from "../lib/store";
import type { SettingsSection } from "../lib/types";
import { AGENT_MOTION, animateAgentLayout } from "./agent/motionPresets";
import { AiSettingsPane } from "./settings/AiSettingsPane";
import {
  AppearanceSettingsPane,
  DiagnosticsSettingsPane,
} from "./settings/AppearanceAndDiagnosticsPane";
import { AudioSettingsPane } from "./settings/AudioSettingsPane";
import { ComputeSettingsPane } from "./settings/ComputeSettingsPane";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";
import { ServersSettingsPane } from "./settings/ServersSettingsPane";
import { TrustSettingsPane } from "./settings/TrustSettingsPane";

interface SectionNavItem {
  id: SettingsSection;
  labelKey: MessageKey;
}

const GENERAL_SECTIONS: SectionNavItem[] = [
  { id: "appearance", labelKey: "settings.nav.appearance" },
  { id: "ai", labelKey: "settings.nav.ai" },
  { id: "servers", labelKey: "settings.nav.servers" },
  { id: "plugins", labelKey: "settings.nav.plugins" },
];

const LOCAL_SECTIONS: SectionNavItem[] = [
  { id: "trust", labelKey: "settings.nav.trust" },
  { id: "audio", labelKey: "settings.nav.audio" },
  { id: "compute", labelKey: "settings.nav.compute" },
  { id: "diagnostics", labelKey: "settings.nav.diagnostics" },
];

export function SettingsView(): JSX.Element {
  const activeSection = linkedSignal<SettingsSection>(
    () => activeRouteParams().settingsSection ?? "appearance",
  );

  const renderNavItem = (item: () => SectionNavItem) => {
    const selected = () => activeSection() === item().id;
    return (
      <Button
        selected={selected()}
        accessibilityLabel={t(item().labelKey)}
        testID={`settings-nav-${item().id}`}
        style={AGENT_MOTION.hover}
        onPress={() => {
          animateAgentLayout(160);
          activeSection.set(item().id);
        }}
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

  return (
    <View testID="settings-view" class="flex-1 bg-background flex-row min-w-0">
      {/* 200px Codync Settings Sidebar */}
      <View class="w-[200px] bg-sidebar border-r border-border flex-col shrink-0">
        <Scroll class="flex-1" contentClass="p-3 gap-4">
          <View class="gap-0.5">
            <Text class="px-2.5 pb-1 text-xs text-ink-tertiary">{t("settings.group.general")}</Text>
            <Each of={GENERAL_SECTIONS} key={(s) => s.id}>
              {(item) => renderNavItem(item)}
            </Each>
          </View>

          <View class="gap-0.5">
            <Text class="px-2.5 pb-1 text-xs text-ink-tertiary">{t("settings.group.local")}</Text>
            <Each of={LOCAL_SECTIONS} key={(s) => s.id}>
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
                ? "max-w-[780px]"
                : "max-w-[720px]"
          }`}
        >
          <If when={activeSection() === "appearance"}>
            <AppearanceSettingsPane />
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
