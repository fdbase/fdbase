/**
 * PluginDetailConfigSection — Lean, iconic macOS-style configuration rows rendered inside
 * `PluginDetailView` ONLY when the plugin has genuine actionable settings, a parent-plugin
 * dependency notice, or Sidecar tools / CLI reference.
 *
 * Eliminates redundant filler rows ("Workspace Scope · Installed", duplicate "Open Workbench",
 * duplicate "Apply Theme/Language", and raw internal `capabilities`/`uiSlots` debug tags).
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { colorScheme, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { normalizePluginAlias } from "../../lib/pluginHierarchy";
import { navigate, pushToast } from "../../lib/store";
import type { CanonicalSettingsSection } from "../../lib/types";
import { ToneBadge, ToneButton, ToneCopyButton, ToneIcon, type ToneIconName } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";
import { resolvePluginAura } from "./pluginCovers";

export interface PluginDetailConfigSectionProps {
  item: StorePluginItem;
  parentPlugin: StorePluginItem | null;
  onSelectPlugin: (item: StorePluginItem) => void;
}

interface CoreConfigLink {
  id: string;
  icon: ToneIconName;
  labelZh: string;
  labelEn: string;
  hintZh: string;
  hintEn: string;
  section: CanonicalSettingsSection;
}

const CORE_CONFIG_LINKS: Readonly<Record<string, readonly CoreConfigLink[]>> = {
  "core.chat": [
    {
      id: "models",
      icon: "sparkles",
      labelZh: "模型与默认路由",
      labelEn: "Models & Default Routing",
      hintZh: "配置默认对话模型、角色模型与容灾回退链",
      hintEn: "Configure default chat models, role routing, and fallback chains",
      section: "models",
    },
  ],
  "core.bots": [
    {
      id: "mcp",
      icon: "cable",
      labelZh: "MCP 工具服务",
      labelEn: "MCP Tool Servers",
      hintZh: "管理空间智能体可调用的外部工具连接",
      hintEn: "Manage external MCP tool connections available to space agents",
      section: "mcp",
    },
    {
      id: "skills",
      icon: "wand-2",
      labelZh: "空间 AI 技能",
      labelEn: "Space AI Skills",
      hintZh: "编排与审查智能体可调用的专属技能包",
      hintEn: "Manage and review playbooks available to space agents",
      section: "skills",
    },
  ],
  "core.agent.harness": [
    {
      id: "engines",
      icon: "terminal",
      labelZh: "本机 CLI 引擎",
      labelEn: "Local CLI Engines",
      hintZh: "探测并配置 Claude Code、Codex、ZeroClaw 等本机执行引擎",
      hintEn: "Detect and configure local CLI execution engines",
      section: "engines",
    },
    {
      id: "permissions",
      icon: "shield",
      labelZh: "信任目录与执行权限",
      labelEn: "Trusted Folders & Permissions",
      hintZh: "限定本机算力可读写的文件目录与审批护栏",
      hintEn: "Scope trusted local directories and approval guardrails",
      section: "permissions",
    },
  ],
  "core.meetings": [
    {
      id: "audio",
      icon: "mic",
      labelZh: "本地录音与采集偏好",
      labelEn: "Local Audio & Capture",
      hintZh: "配置麦克风、系统音频源与录制提示选项",
      hintEn: "Configure microphone, system audio sources, and consent banners",
      section: "audio",
    },
  ],
  "core.workflows": [
    {
      id: "approvals",
      icon: "check-square",
      labelZh: "审批中心与执行护栏",
      labelEn: "Approval Center & Guardrails",
      hintZh: "查看并处理自动化流程触发的人工审批节点",
      hintEn: "Review and resolve approval checkpoints triggered by workflows",
      section: "approvals",
    },
  ],
  "core.workspace": [
    {
      id: "typography",
      icon: "type",
      labelZh: "字体与阅读排版",
      labelEn: "Typography & Reading",
      hintZh: "调整知识库文档字体方案与全局字号比例",
      hintEn: "Adjust document font family and global typography scale",
      section: "typography",
    },
  ],
};

export function PluginDetailConfigSection(props: PluginDetailConfigSectionProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const isDark = () => colorScheme() === "dark";
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const aura = () => resolvePluginAura(props.item);

  const coreConfigLinks = () =>
    props.item.kind === "core" && props.item.installed && !isInheritedOff()
      ? (CORE_CONFIG_LINKS[normalizePluginAlias(props.item.id)] ?? [])
      : [];

  const showThemeAppearanceLink = () =>
    props.item.kind === "theme" && props.item.installed;

  const showThirdPartyConfig = () =>
    props.item.kind === "plugin" && props.item.installed && !isInheritedOff();

  const hasInstallCommand = () =>
    props.item.kind === "plugin" && Boolean(props.item.installCommand);

  const hasActionableContent = () =>
    isInheritedOff() ||
    coreConfigLinks().length > 0 ||
    showThemeAppearanceLink() ||
    showThirdPartyConfig() ||
    hasInstallCommand();

  const iconTileStyle = () => {
    const a = aura();
    if (!a) return undefined;
    return {
      backgroundColor: isDark() ? a.softDarkBg : a.softLightBg,
      borderColor: isDark() ? a.softDarkBorder : a.softLightBorder,
    };
  };

  return (
    <If when={hasActionableContent()}>
      <View testID="plugin-detail-config" class="mt-6 pt-5 border-t border-border gap-3">
        <Text class="text-base font-medium text-foreground">
          {isZh() ? "相关配置" : "Settings"}
        </Text>

        {/* Parent Plugin Dependency Notice */}
        <If when={isInheritedOff()}>
          <View class="border-l-2 border-border pl-4 py-1 flex-row items-center justify-between gap-4">
            <Text class="text-sm text-ink-secondary flex-1">
              {isZh()
                ? `父插件「${props.parentPlugin?.title ?? ""}」尚未安装，安装父插件后此子插件配置才会生效。`
                : `Parent plugin "${props.parentPlugin?.title ?? ""}" is not installed. Install it first to activate this sub-plugin.`}
            </Text>
            <If when={props.parentPlugin !== null}>
              <ToneButton
                variant="secondary"
                size="sm"
                testID="plugin-detail-open-parent-btn"
                label={isZh() ? "查看父插件" : "View Parent"}
                onPress={() => {
                  if (props.parentPlugin) props.onSelectPlugin(props.parentPlugin);
                }}
              />
            </If>
          </View>
        </If>

        {/* Core Plugin Iconic Settings Rows */}
        <If when={coreConfigLinks().length > 0}>
          <View style={G2} class="rounded-[12px] border border-border bg-surface overflow-hidden">
            <Each of={coreConfigLinks()} key={(link) => link.id}>
              {(link, idx) => (
                <Button
                  testID={`plugin-detail-config-link-${link().id}`}
                  accessibilityLabel={isZh() ? link().labelZh : link().labelEn}
                  style={AGENT_MOTION.hover}
                  onPress={() => navigate("settings", { settingsSection: link().section })}
                  class={`w-full px-3.5 py-3 flex-row items-center gap-3 bg-transparent hover:bg-tint-field ${
                    idx() < coreConfigLinks().length - 1 ? "border-b border-border" : ""
                  }`}
                >
                  <View
                    style={iconTileStyle()}
                    class={`w-8 h-8 rounded-[9px] border items-center justify-center shrink-0 ${
                      aura() ? "" : "border-border bg-tint-field"
                    }`}
                  >
                    <ToneIcon name={link().icon} size={15} class="tint-foreground" />
                  </View>
                  <View class="flex-1 min-w-0 items-start gap-0.5">
                    <Text class="text-sm font-medium text-foreground">
                      {isZh() ? link().labelZh : link().labelEn}
                    </Text>
                    <Text class="text-xs text-ink-tertiary truncate w-full">
                      {isZh() ? link().hintZh : link().hintEn}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1 shrink-0">
                    <Text class="text-xs text-ink-tertiary">
                      {isZh() ? "前往设置" : "Configure"}
                    </Text>
                    <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary" />
                  </View>
                </Button>
              )}
            </Each>
          </View>
        </If>

        {/* Theme Appearance Shortcut Row */}
        <If when={showThemeAppearanceLink()}>
          <View style={G2} class="rounded-[12px] border border-border bg-surface overflow-hidden">
            <Button
              accessibilityLabel={isZh() ? "主题色与外观偏好" : "Accent Color & Appearance"}
              style={AGENT_MOTION.hover}
              onPress={() => navigate("settings", { settingsSection: "appearance" })}
              class="w-full px-3.5 py-3 flex-row items-center gap-3 bg-transparent hover:bg-tint-field"
            >
              <View class="w-8 h-8 rounded-[9px] border border-border bg-tint-field items-center justify-center shrink-0">
                <ToneIcon name="palette" size={15} class="tint-foreground" />
              </View>
              <View class="flex-1 min-w-0 items-start gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {isZh() ? "主题色与外观偏好" : "Accent Color & Appearance"}
                </Text>
                <Text class="text-xs text-ink-tertiary truncate w-full">
                  {isZh()
                    ? "在外观设置中搭配强调色与跟随系统浅深色模式"
                    : "Pair with accent hues and system light/dark preferences"}
                </Text>
              </View>
              <View class="flex-row items-center gap-1 shrink-0">
                <Text class="text-xs text-ink-tertiary">
                  {isZh() ? "前往设置" : "Open"}
                </Text>
                <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary" />
              </View>
            </Button>
          </View>
        </If>

        {/* Third-Party Extension Runtime & Registered Tools */}
        <If when={showThirdPartyConfig()}>
          <View class="gap-3">
            <View class="rounded-[12px] border border-border bg-surface px-3.5 py-2.5 gap-2">
              <View class="flex-row items-center justify-between gap-4">
                <Text class="text-xs text-ink-tertiary">
                  {t("settings.plugins.detail.specRuntime")}
                </Text>
                <Text class="text-xs font-mono text-foreground">{props.item.runtimeLabel}</Text>
              </View>
              <If when={Boolean(props.item.resourceEnvelope)}>
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-xs text-ink-tertiary">
                    {t("settings.plugins.detail.resourceEnvelope")}
                  </Text>
                  <Text class="text-xs font-mono text-foreground">
                    {props.item.resourceEnvelope}
                  </Text>
                </View>
              </If>
              <If when={Boolean(props.item.scopes && props.item.scopes.length > 0)}>
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-xs text-ink-tertiary">
                    {t("settings.plugins.detail.scopes")}
                  </Text>
                  <Text class="text-xs font-mono text-foreground">
                    {(props.item.scopes ?? []).join(", ")}
                  </Text>
                </View>
              </If>
            </View>

            <If when={Boolean(props.item.tools && props.item.tools.length > 0)}>
              <View
                testID="plugin-detail-tools"
                class="rounded-[12px] border border-border bg-surface px-3.5"
              >
                <Each of={props.item.tools ?? []} key={(tool) => tool.name}>
                  {(tool, idx) => (
                    <View
                      class={`py-3 gap-1 ${idx() < (props.item.tools?.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-sm font-mono text-foreground">{tool().name}</Text>
                        <ToneBadge
                          label={
                            tool().risk === "write_requires_approval"
                              ? t("settings.plugins.detail.riskApproval")
                              : t("settings.plugins.detail.riskReadOnly")
                          }
                          tone={tool().risk === "write_requires_approval" ? "warning" : "neutral"}
                        />
                      </View>
                      <Text class="text-xs text-ink-secondary">{tool().description}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>

        {/* Optional CLI command reference for Sidecar extensions */}
        <If when={hasInstallCommand()}>
          <View
            testID="plugin-detail-install-box"
            style={G2}
            class="rounded-[10px] bg-tint-field px-3.5 py-2.5 flex-row items-center justify-between gap-3"
          >
            <Text class="flex-1 text-sm font-mono text-foreground">
              {props.item.installCommand}
            </Text>
            <ToneCopyButton
              text={() => props.item.installCommand ?? ""}
              label={t("settings.plugins.action.copyCommand")}
              copiedLabel={t("settings.plugins.action.copied")}
              onCopied={() =>
                pushToast({
                  title: t("settings.plugins.toast.copied"),
                  severity: "success",
                })
              }
            />
          </View>
        </If>
      </View>
    </If>
  );
}
