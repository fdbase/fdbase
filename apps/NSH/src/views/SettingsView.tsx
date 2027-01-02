/**
 * SettingsView — ZCode-style dedicated 2-column Settings view aligned with Tone UI v1.3:
 * - 248px sidebar: top `← Back to Workspace` button and 4 human-friendly groups
 *   (15 items, every item with a 16px monochrome ToneIcon).
 * - Right canvas: `max-w-[740px]` standard (`max-w-[920px]` for dense `plugins`/`approvals`),
 *   clean 24px headers, `rounded-[12px]` grouped cards, and on-demand read-only / policy-lock banners.
 * - Full backwards-compatible section ID aliasing (`providers`/`ai` -> `models`, `network` -> `general`,
 *   `harness` -> `engines`, `trust` -> `permissions`, `fonts`/`font` -> `typography`).
 */
import { cleanup, effect, type JSX, linkedSignal, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../lib/shortcuts";
import {
  activeRoute,
  activeRouteParams,
  activeServer,
  canonicalizeSettingsSection,
  currentUser,
  exitSettings,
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
import { triggerSettingsHighlight } from "./settings/settingsSearchIndex";
import { SkillsSettingsPane } from "./settings/SkillsSettingsPane";
import { TrustSettingsPane } from "./settings/TrustSettingsPane";
import { TypographySettingsPane } from "./settings/TypographySettingsPane";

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
      { id: "typography", labelKey: "settings.nav.typography", icon: "type" },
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

  // Trigger highlight if route params arrived with an anchor (e.g. legacy "network" alias)
  effect(() => {
    const anchor = activeRouteParams().anchor;
    if (anchor) {
      triggerSettingsHighlight(anchor);
    }
  });

  const stopEsc = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
    if (activeRoute() === "settings") {
      exitSettings();
      return true;
    }
    return false;
  });

  cleanup(() => {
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

  return (
    <View testID="settings-view" class="flex-1 bg-background flex-row min-w-0">
      {/* 248px Dedicated Settings Sidebar */}
      <View class="w-[248px] bg-sidebar border-r border-border flex-col shrink-0">
        {/* Top Return-to-Workspace */}
        <View class="px-3 pt-3 pb-2 border-b border-border">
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
        </View>

        {/* Grouped Navigation */}
        <Scroll class="flex-1" contentClass="p-3 gap-[18px]">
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
        </Scroll>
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

          {/* Mounted Sections (15 canonical items) */}
          <If when={activeSection() === "general"}>
            <GeneralSettingsPane />
          </If>
          <If when={activeSection() === "appearance"}>
            <AppearanceSettingsPane onNavigateTypography={() => selectSection("typography")} />
          </If>
          <If when={activeSection() === "typography"}>
            <TypographySettingsPane />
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
