/**
 * PluginDetailConfigSection — Unified per-plugin configuration section rendered inside
 * `PluginDetailView` for Core parent/child plugins, Theme packs, Language packs, and Extensions.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { normalizePluginAlias } from "../../lib/pluginHierarchy";
import { navigate, pushToast } from "../../lib/store";
import type { CanonicalSettingsSection } from "../../lib/types";
import { ToneBadge, ToneButton, ToneCopyButton } from "../../ui";
import { G2 } from "../agent/motionPresets";
import { LocalePackDetailSection } from "./LocalePackDetailSection";

export interface PluginDetailConfigSectionProps {
  item: StorePluginItem;
  parentPlugin: StorePluginItem | null;
  busy?: boolean;
  onSelectPlugin: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onApplyTheme?: (item: StorePluginItem) => void;
  onApplyLocale?: (item: StorePluginItem) => void;
}

interface CoreConfigLink {
  id: string;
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
      labelZh: "MCP 工具服务",
      labelEn: "MCP Tool Servers",
      hintZh: "管理空间机器人可调用的外部 MCP 工具连接",
      hintEn: "Manage external MCP tool connections available to space bots",
      section: "mcp",
    },
    {
      id: "skills",
      labelZh: "空间 AI 技能",
      labelEn: "Space AI Skills",
      hintZh: "编排与审查机器人自动触发的 SKILL.md 技能包",
      hintEn: "Manage and review SKILL.md playbooks triggered by space bots",
      section: "skills",
    },
  ],
  "core.agent.harness": [
    {
      id: "engines",
      labelZh: "本机 CLI 引擎",
      labelEn: "Local CLI Engines",
      hintZh: "探测并配置 Claude Code、Codex、ZeroClaw 等本机执行引擎",
      hintEn: "Detect and configure local CLI execution engines",
      section: "engines",
    },
    {
      id: "permissions",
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
      labelZh: "本地录音与合规采集",
      labelEn: "Local Audio & Consent Capture",
      hintZh: "配置麦克风/系统音频源与 PIPL 明示授权采集选项",
      hintEn: "Configure microphone/system audio sources and explicit consent options",
      section: "audio",
    },
  ],
  "core.workflows": [
    {
      id: "approvals",
      labelZh: "审批中心与执行护栏",
      labelEn: "Approval Center & Guardrails",
      hintZh: "查看并处理自动化工作流触发的 HITL 人工审批节点",
      hintEn: "Review and resolve HITL approval checkpoints triggered by workflows",
      section: "approvals",
    },
  ],
  "core.workspace": [
    {
      id: "typography",
      labelZh: "字体与排版偏好",
      labelEn: "Typography & Reading",
      hintZh: "调整知识库文档字体方案与全局字号比例",
      hintEn: "Adjust document font family and global typography scale",
      section: "typography",
    },
  ],
};

export function PluginDetailConfigSection(props: PluginDetailConfigSectionProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const coreConfigLinks = () =>
    props.item.kind === "core"
      ? (CORE_CONFIG_LINKS[normalizePluginAlias(props.item.id)] ?? [])
      : [];

  return (
    <View testID="plugin-detail-config" class="gap-3">
      <View class="pb-2 border-b border-border">
        <Text class="text-lg font-semibold text-foreground">
          {isZh() ? "插件配置" : "Configuration"}
        </Text>
      </View>

      <If
        when={props.item.installed}
        else={
          <View
            style={G2}
            class="rounded-lg border border-border bg-surface p-4 flex-row items-center justify-between gap-4"
          >
            <Text class="text-sm text-ink-secondary flex-1">
              {isZh()
                ? `安装「${props.item.title}」后，可在此详情页进行配置与管理。`
                : `Install "${props.item.title}" to configure it here.`}
            </Text>
            <ToneButton
              variant="primary"
              size="sm"
              testID="plugin-detail-config-install-btn"
              busy={Boolean(props.busy)}
              disabled={Boolean(props.busy) || isInheritedOff()}
              label={t("settings.plugins.locale.install")}
              onPress={() => props.onInstall(props.item)}
            />
          </View>
        }
      >
        <If
          when={!isInheritedOff()}
          else={
            <View
              style={G2}
              class="rounded-lg border border-border bg-surface p-4 flex-row items-center justify-between gap-4"
            >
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
          }
        >
          {/* Theme Configuration & Palette Preview */}
          <If when={props.item.kind === "theme"}>
            <View class="gap-3">
              <If when={Boolean(props.item.paletteSwatches && props.item.paletteSwatches.length > 0)}>
                <View testID="plugin-detail-palette" class="flex-row gap-2.5">
                  <Each of={props.item.paletteSwatches ?? []} key={(s) => s.token}>
                    {(swatch) => (
                      <View
                        style={G2}
                        class="flex-1 min-w-0 rounded-lg bg-surface border border-border overflow-hidden"
                      >
                        <View
                          style={{ backgroundColor: swatch().hex, height: 44 }}
                          class="w-full border-b border-border"
                        />
                        <View class="p-2.5 gap-0.5">
                          <Text class="text-sm font-medium text-foreground truncate">
                            {swatch().label}
                          </Text>
                          <Text class="text-xs font-mono text-ink-tertiary truncate">
                            {swatch().token}
                          </Text>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              <View style={G2} class="rounded-lg border border-border bg-surface overflow-hidden">
                <View class="px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base font-medium text-foreground">
                      {isZh() ? "启用为当前主题" : "Active Appearance Theme"}
                    </Text>
                    <Text class="text-xs text-ink-tertiary">
                      {isZh()
                        ? "即时切换工作区浅色/深色表面与语义色板"
                        : "Switch workspace surfaces and semantic palette immediately"}
                    </Text>
                  </View>
                  <If
                    when={Boolean(props.item.isActiveTheme)}
                    else={
                      <ToneButton
                        variant="primary"
                        size="sm"
                        testID="plugin-detail-apply-theme-btn"
                        label={t("settings.plugins.action.applyTheme")}
                        onPress={() => props.onApplyTheme?.(props.item)}
                      />
                    }
                  >
                    <ToneBadge label={t("settings.plugins.status.activeTheme")} tone="accent" />
                  </If>
                </View>

                <View class="px-4 py-3 flex-row items-center justify-between gap-4">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base font-medium text-foreground">
                      {isZh() ? "主题色与外观偏好" : "Accent Color & Appearance"}
                    </Text>
                    <Text class="text-xs text-ink-tertiary">
                      {isZh()
                        ? "在外观设置中搭配强调色与跟随系统浅深色模式"
                        : "Pair with accent hues and system light/dark preferences"}
                    </Text>
                  </View>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={isZh() ? "前往外观设置" : "Appearance Settings"}
                    onPress={() => navigate("settings", { settingsSection: "appearance" })}
                  />
                </View>
              </View>
            </View>
          </If>

          {/* Language Pack Configuration & Specimen */}
          <If when={props.item.kind === "locale" && Boolean(props.item.localePack)}>
            <View class="gap-3">
              <View style={G2} class="rounded-lg border border-border bg-surface px-4 py-3 flex-row items-center justify-between gap-4">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-base font-medium text-foreground">
                    {isZh() ? "启用为当前界面语言" : "Active Display Language"}
                  </Text>
                  <Text class="text-xs text-ink-tertiary">
                    {isZh()
                      ? "切换后立即生效，无需重启桌面应用"
                      : "Applies immediately across the app without restarting"}
                  </Text>
                </View>
                <If
                  when={Boolean(props.item.localePack?.isActive)}
                  else={
                    <ToneButton
                      variant="primary"
                      size="sm"
                      testID="plugin-detail-apply-locale-btn"
                      busy={Boolean(props.busy)}
                      disabled={Boolean(props.busy)}
                      label={t("settings.plugins.locale.useNow")}
                      onPress={() => props.onApplyLocale?.(props.item)}
                    />
                  }
                >
                  <ToneBadge label={t("settings.plugins.locale.active")} tone="accent" />
                </If>
              </View>

              <LocalePackDetailSection pack={props.item.localePack!} />
            </View>
          </If>

          {/* Core / Child Plugin Configuration */}
          <If when={props.item.kind === "core"}>
            <View class="gap-3">
              <View style={G2} class="rounded-lg border border-border bg-surface overflow-hidden">
                <View
                  class={`px-4 py-3 flex-row items-center justify-between gap-4 ${
                    props.item.openRoute || coreConfigLinks().length > 0 ? "border-b border-border" : ""
                  }`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base font-medium text-foreground">
                      {isZh() ? "空间作用域" : "Workspace Scope"}
                    </Text>
                    <Text class="text-xs text-ink-tertiary">
                      {isZh()
                        ? "已在当前空间安装生效；卸载仅隐藏入口，底层 PG17 数据零丢失"
                        : "Installed for the active space; uninstalling hides UI while preserving PG17 data"}
                    </Text>
                  </View>
                  <ToneBadge label={t("settings.plugins.tab.installed")} tone="success" />
                </View>

                <If when={Boolean(props.item.openRoute)}>
                  <View
                    class={`px-4 py-3 flex-row items-center justify-between gap-4 ${
                      coreConfigLinks().length > 0 ? "border-b border-border" : ""
                    }`}
                  >
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-base font-medium text-foreground">
                        {isZh() ? "打开功能工作台" : "Open Workbench"}
                      </Text>
                      <Text class="text-xs text-ink-tertiary">
                        {isZh()
                          ? `直接进入「${props.item.title}」主界面`
                          : `Jump directly to "${props.item.title}"`}
                      </Text>
                    </View>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      testID="plugin-detail-open-btn"
                      label={t("common.open")}
                      onPress={() => props.onOpenRoute?.(props.item)}
                    />
                  </View>
                </If>

                <Each of={coreConfigLinks()} key={(link) => link.id}>
                  {(link, idx) => (
                    <View
                      class={`px-4 py-3 flex-row items-center justify-between gap-4 ${
                        idx() < coreConfigLinks().length - 1 ? "border-b border-border" : ""
                      }`}
                    >
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-base font-medium text-foreground">
                          {isZh() ? link().labelZh : link().labelEn}
                        </Text>
                        <Text class="text-xs text-ink-tertiary">
                          {isZh() ? link().hintZh : link().hintEn}
                        </Text>
                      </View>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        testID={`plugin-detail-config-link-${link().id}`}
                        label={isZh() ? "配置" : "Configure"}
                        onPress={() => navigate("settings", { settingsSection: link().section })}
                      />
                    </View>
                  )}
                </Each>
              </View>

              <If
                when={Boolean(
                  (props.item.capabilities && props.item.capabilities.length > 0) ||
                    (props.item.uiSlots && props.item.uiSlots.length > 0),
                )}
              >
                <View class="flex-row flex-wrap gap-2">
                  <Each of={props.item.capabilities ?? []} key={(c) => `cap:${c}`}>
                    {(cap) => <ToneBadge label={cap()} tone="neutral" />}
                  </Each>
                  <Each of={props.item.uiSlots ?? []} key={(s) => `slot:${s}`}>
                    {(slot) => <ToneBadge label={slot()} tone="accent" />}
                  </Each>
                </View>
              </If>
            </View>
          </If>

          {/* Third-Party Extension Configuration */}
          <If when={props.item.kind === "plugin"}>
            <View class="gap-3">
              <View style={G2} class="rounded-lg border border-border bg-surface p-4 gap-2.5">
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-sm text-ink-tertiary">
                    {t("settings.plugins.detail.specRuntime")}
                  </Text>
                  <Text class="text-sm font-mono text-foreground">{props.item.runtimeLabel}</Text>
                </View>
                <If when={Boolean(props.item.resourceEnvelope)}>
                  <View class="flex-row items-center justify-between gap-4">
                    <Text class="text-sm text-ink-tertiary">
                      {t("settings.plugins.detail.resourceEnvelope")}
                    </Text>
                    <Text class="text-sm font-mono text-foreground">{props.item.resourceEnvelope}</Text>
                  </View>
                </If>
                <If when={Boolean(props.item.scopes && props.item.scopes.length > 0)}>
                  <View class="flex-row items-center justify-between gap-4">
                    <Text class="text-sm text-ink-tertiary">
                      {t("settings.plugins.detail.scopes")}
                    </Text>
                    <Text class="text-sm font-mono text-foreground">
                      {(props.item.scopes ?? []).join(", ")}
                    </Text>
                  </View>
                </If>
              </View>

              <If when={Boolean(props.item.tools && props.item.tools.length > 0)}>
                <View testID="plugin-detail-tools" style={G2} class="rounded-lg bg-surface border border-border overflow-hidden">
                  <Each of={props.item.tools ?? []} key={(tool) => tool.name}>
                    {(tool, idx) => (
                      <View
                        class={`px-4 py-3 gap-1 ${idx() < (props.item.tools?.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-base font-mono font-medium text-foreground">
                            {tool().name}
                          </Text>
                          <ToneBadge
                            label={
                              tool().risk === "write_requires_approval"
                                ? t("settings.plugins.detail.riskApproval")
                                : t("settings.plugins.detail.riskReadOnly")
                            }
                            tone={tool().risk === "write_requires_approval" ? "warning" : "neutral"}
                          />
                        </View>
                        <Text class="text-sm text-ink-secondary">{tool().description}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </If>
      </If>

      {/* Optional CLI command reference for Sidecar extensions */}
      <If when={props.item.kind === "plugin" && Boolean(props.item.installCommand)}>
        <View testID="plugin-detail-install-box" style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2">
          <View class="flex-row items-center justify-between gap-3">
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
        </View>
      </If>
    </View>
  );
}
