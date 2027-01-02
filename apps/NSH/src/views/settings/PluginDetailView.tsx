/**
 * PluginDetailView — Full Plugin Marketplace detail page for any built-in Core module,
 * official Registry extension/template/theme, dynamic MCP/Skill, or local CLI Harness.
 */
import { Clipboard, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  formatPackageBytes,
  PLUGIN_MARKET_GROUP_LABEL_KEY,
  type PluginMarketGroup,
  type StorePluginItem,
} from "../../lib/pluginCatalog";
import { navigate, pushToast } from "../../lib/store";
import type { McpServerSummary, SkillSummary } from "../../lib/types";
import { PluginIcon, ToneBadge, ToneButton, ToneCopyButton, ToneDialog, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";
import { LocalePackDetailSection } from "./LocalePackDetailSection";
import { McpInspectorSection } from "./McpInspectorSection";
import { SkillInspectorSection } from "./SkillInspectorSection";

export interface PluginDetailViewProps {
  item: StorePluginItem;
  allItems: StorePluginItem[];
  spaceId: string;
  busy?: boolean;
  onBack: () => void;
  onSelectPlugin: (item: StorePluginItem) => void;
  onToggle?: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onHotReload?: () => void;
  hotReloading?: boolean;
  hotReloadStatus?: string;
  onDeployTemplate?: (item: StorePluginItem) => void;
  onApplyTheme?: (item: StorePluginItem) => void;
  onInstallLocale?: (item: StorePluginItem) => void;
  onUninstallLocale?: (item: StorePluginItem) => void;
  onApplyLocale?: (item: StorePluginItem) => void;
  onRefreshHarnesses?: () => void;
  onEditMcp?: (server: McpServerSummary) => void;
  onMcpUpdated?: (server: McpServerSummary) => void;
  onMcpDeleted?: (serverId: string) => void;
  onEditSkill?: (skill: SkillSummary) => void;
  onSkillDeleted?: (skillId: string) => void;
}

function marketGroupLabel(group: PluginMarketGroup): string {
  return t(PLUGIN_MARKET_GROUP_LABEL_KEY[group]);
}

function inferNetworkPolicyLabel(item: StorePluginItem, isZh: boolean): string {
  if (item.publicRoutes && item.publicRoutes.length > 0) {
    return isZh
      ? `受控白名单外联 (${item.publicRoutes.join(", ")})`
      : `Allowlist outbound (${item.publicRoutes.join(", ")})`;
  }
  const sec = `${item.securityLabel} ${item.securityNote ?? ""}`.toLowerCase();
  if (sec.includes("allowlist") || sec.includes("outbound") || sec.includes("外联")) {
    return isZh ? "受控白名单外联 (allowlist)" : "Allowlist outbound (allowlist)";
  }
  return isZh ? "禁止外网出站 (none · 本地沙箱)" : "No outbound network (none · local sandbox)";
}

function inferRiskLevel(
  item: StorePluginItem,
  isZh: boolean,
): { label: string; tone: "neutral" | "warning" | "danger" } {
  const hasWriteTool = (item.tools ?? []).some((tool) => tool.risk === "write_requires_approval");
  if (hasWriteTool) {
    return {
      label: isZh ? "中风险 · 含写操作（需审批）" : "Medium Risk · Write tools (HITL)",
      tone: "warning",
    };
  }
  if (item.kind === "harness") {
    return {
      label: isZh ? "本机受控进程 · 需 HITL" : "Local Supervised Process · HITL",
      tone: "warning",
    };
  }
  return {
    label: isZh ? "低风险 · 只读 / 声明式" : "Low Risk · Read-only / Declarative",
    tone: "neutral",
  };
}

export function PluginDetailView(props: PluginDetailViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const copied = signal(false);
  const permDialogOpen = signal(false);

  const copyCommand = async (cmd: string) => {
    try {
      await Clipboard.write({ text: cmd });
    } catch {
      // headless / unsupported clipboard fallback
    }
    copied.set(true);
    pushToast({
      title: t("settings.plugins.toast.copied"),
      severity: "success",
    });
    setTimeout(() => copied.set(false), 1800);
  };

  const relatedItems = (): StorePluginItem[] => {
    const slugs = props.item.relatedSlugs ?? [];
    if (slugs.length === 0) return [];
    const resolved: StorePluginItem[] = [];
    for (const s of slugs) {
      const hit = props.allItems.find(
        (candidate) =>
          (candidate.slug === s || candidate.id === s) && candidate.id !== props.item.id,
      );
      if (hit) resolved.push(hit);
    }
    return resolved.slice(0, 3);
  };

  const canOpenWorkspace = () => Boolean(props.item.enabled && props.item.openRoute);

  return (
    <View testID="plugin-detail-view" class="gap-6 pb-8">
      {/* Top Breadcrumb Bar */}
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <Button
            testID="plugin-detail-back"
            accessibilityLabel={t("settings.plugins.action.backToStore")}
            style={AGENT_MOTION.hover}
            onPress={() => props.onBack()}
            class="flex-row items-center gap-1.5 px-2.5 h-8 rounded-sm bg-tint-field hover:bg-tint-strong"
          >
            <ToneIcon name="chevron-left" size={14} class="tint-foreground" />
            <Text class="text-base font-medium text-foreground">
              {t("settings.plugins.action.backToStore")}
            </Text>
          </Button>
          <Text class="text-sm text-ink-tertiary">/</Text>
          <Text testID="plugin-detail-breadcrumb-group" class="text-sm text-ink-secondary">
            {marketGroupLabel(props.item.marketGroup)}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <If when={Boolean(props.hotReloadStatus)}>
            <Text testID="plugin-detail-hot-reload-status" class="text-xs font-mono text-ink-tertiary">
              {props.hotReloadStatus}
            </Text>
          </If>
          <If when={Boolean(props.onHotReload)}>
            <ToneButton
              variant="secondary"
              size="sm"
              testID="plugin-detail-hot-reload-btn"
              disabled={Boolean(props.hotReloading)}
              label={props.hotReloading ? (isZh() ? "重载中…" : "Reloading…") : (isZh() ? "热重载" : "Hot Reload")}
              onPress={() => props.onHotReload?.()}
            />
          </If>
        </View>
      </View>

      {/* Hero Header */}
      <View class="flex-row items-start justify-between gap-5">
        <View class="flex-1 min-w-0 flex-row items-start gap-4">
          <PluginIcon
            id={props.item.id}
            slug={props.item.slug}
            moduleId={props.item.moduleId}
            iconKey={props.item.iconKey}
            category={props.item.kind}
            glyph={props.item.localePack?.scriptGlyph}
            active={props.item.localePack?.isActive}
            size="lg"
          />
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text testID="plugin-detail-title" class="text-2xl font-semibold text-foreground">
                {props.item.title}
              </Text>
              <If when={Boolean(props.item.isActiveTheme)}>
                <ToneBadge label={t("settings.plugins.status.activeTheme")} tone="accent" />
              </If>
              <If when={Boolean(props.item.localePack?.isActive)}>
                <ToneBadge label={t("settings.plugins.locale.active")} tone="accent" />
              </If>
              <If when={Boolean(props.item.localePack?.installed && !props.item.localePack?.isActive)}>
                <ToneBadge label={t("settings.plugins.locale.installed")} tone="success" />
              </If>
              <If when={props.item.kind === "template" && props.item.status === "installed"}>
                <ToneBadge label={t("settings.plugins.status.deployed")} tone="success" />
              </If>
              <If when={props.item.status === "connected" && !props.item.isActiveTheme}>
                <ToneBadge label={t("settings.plugins.status.connected")} tone="success" />
              </If>
              <If when={Boolean(props.item.healthWarning)}>
                <ToneBadge
                  label={props.item.mcpServer?.circuit_open_until ? t("settings.plugins.status.circuitOpen") : t("settings.plugins.status.degraded")}
                  tone={props.item.mcpServer?.circuit_open_until ? "warning" : "danger"}
                />
              </If>
            </View>
            <Text class="text-base text-ink-secondary">{props.item.tagline}</Text>
            <Text testID="plugin-detail-developer" class="text-sm text-ink-tertiary pt-0.5">
              {(() => {
                const dev = props.item.developer;
                const origin = props.item.originLabel ?? "";
                const suffix = origin.startsWith(`${dev} · `) ? origin.slice(dev.length + 3) : origin === dev ? "" : origin;
                const base = t("settings.plugins.detail.developerLine", { developer: dev });
                return suffix ? `${base} · ${suffix}` : base;
              })()}
            </Text>
          </View>
        </View>

        {/* Right Action CTAs (Single Primary Focus P0-05) */}
        <View class="shrink-0 flex-row items-center gap-2 pt-1">
          <If when={props.item.kind === "harness"}>
            <ToneButton variant="secondary" testID="plugin-detail-open-harness" label={t("settings.nav.harness")} onPress={() => navigate("settings", { settingsSection: "harness" })} />
          </If>
          <If when={props.item.id.startsWith("mcp.")}>
            <ToneButton variant="secondary" testID="plugin-detail-open-mcp" label={t("settings.nav.mcp")} onPress={() => navigate("settings", { settingsSection: "mcp" })} />
          </If>
          <If when={props.item.id.startsWith("skill.")}>
            <ToneButton variant="secondary" testID="plugin-detail-open-skills" label={t("settings.nav.skills")} onPress={() => navigate("settings", { settingsSection: "skills" })} />
          </If>
          <ToneButton variant="secondary" testID="plugin-detail-permissions-btn" label={isZh() ? "权限审查" : "Permissions"} onPress={() => permDialogOpen.set(true)} />

          {/* Template CTA */}
          <If when={props.item.kind === "template"}>
            <If
              when={props.item.status === "installed"}
              else={
                <ToneButton
                  variant="primary"
                  testID="plugin-detail-deploy-btn"
                  busy={Boolean(props.busy)}
                  label={props.busy ? t("settings.plugins.action.deploying") : t("settings.plugins.action.deploy")}
                  onPress={() => props.onDeployTemplate?.(props.item)}
                />
              }
            >
              <ToneButton variant="primary" testID="plugin-detail-open-btn" label={t("common.open")} onPress={() => props.onOpenRoute?.(props.item)} />
            </If>
          </If>

          {/* Theme CTA */}
          <If when={props.item.kind === "theme"}>
            <If
              when={Boolean(props.item.isActiveTheme)}
              else={
                <ToneButton variant="primary" testID="plugin-detail-apply-theme-btn" label={t("settings.plugins.action.applyTheme")} onPress={() => props.onApplyTheme?.(props.item)} />
              }
            >
              <ToneBadge label={t("settings.plugins.status.activeTheme")} tone="accent" />
            </If>
          </If>

          {/* Language Pack CTA (official & local/community packs equal) */}
          <If when={props.item.kind === "locale" && Boolean(props.item.localePack)}>
            <If
              when={Boolean(props.item.localePack?.installed)}
              else={
                <ToneButton
                  variant="primary"
                  testID="plugin-detail-install-locale-btn"
                  busy={Boolean(props.busy)}
                  disabled={Boolean(props.busy)}
                  label={t("settings.plugins.locale.install")}
                  onPress={() => props.onInstallLocale?.(props.item)}
                />
              }
            >
              <View class="flex-row items-center gap-2">
                <If when={!props.item.localePack?.isActive}>
                  <ToneButton
                    variant="primary"
                    testID="plugin-detail-apply-locale-btn"
                    busy={Boolean(props.busy)}
                    disabled={Boolean(props.busy)}
                    label={t("settings.plugins.locale.useNow")}
                    onPress={() => props.onApplyLocale?.(props.item)}
                  />
                </If>
                <ToneButton
                  variant="secondary"
                  testID="plugin-detail-uninstall-locale-btn"
                  disabled={Boolean(props.busy) || !props.item.localePack?.canUninstall}
                  tooltip={!props.item.localePack?.canUninstall ? t("settings.plugins.locale.lastLocaleGuard") : undefined}
                  accessibilityLabel={
                    props.item.localePack?.canUninstall
                      ? t("settings.plugins.locale.uninstall")
                      : t("settings.plugins.locale.lastLocaleGuard")
                  }
                  label={t("settings.plugins.locale.uninstall")}
                  onPress={() => props.onUninstallLocale?.(props.item)}
                />
              </View>
            </If>
          </If>

          {/* Harness CTA */}
          <If when={props.item.kind === "harness"}>
            <View class="flex-row items-center gap-2">
              <If when={Boolean(props.item.openRoute)}>
                <ToneButton
                  variant="primary"
                  testID="plugin-detail-open-btn"
                  label={t("settings.plugins.action.openInWorkbench")}
                  onPress={() => props.onOpenRoute?.(props.item)}
                />
              </If>
              <ToneButton
                variant="secondary"
                testID="plugin-detail-redetect-btn"
                label={t("settings.plugins.action.redetect")}
                onPress={() => props.onRefreshHarnesses?.()}
              />
            </View>
          </If>

          {/* Core / MCP / Skill CTA */}
          <If when={props.item.toggleable}>
            <View class="flex-row items-center gap-2">
              <If when={canOpenWorkspace()}>
                <ToneButton
                  variant="primary"
                  testID="plugin-detail-open-btn"
                  label={t("common.open")}
                  onPress={() => props.onOpenRoute?.(props.item)}
                />
              </If>
              <ToneButton
                variant={
                  canOpenWorkspace() ? "secondary" : props.item.enabled ? "secondary" : "primary"
                }
                testID="plugin-detail-toggle-btn"
                busy={Boolean(props.busy)}
                disabled={Boolean(props.busy)}
                label={
                  props.item.enabled
                    ? t("settings.plugins.action.disable")
                    : t("settings.plugins.action.enable")
                }
                onPress={() => props.onToggle?.(props.item, !props.item.enabled)}
              />
            </View>
          </If>

          {/* Official Sidecar Plugin Deployment CTA (uninstalled / non-toggleable) */}
          <If
            when={
              props.item.kind === "plugin" &&
              !props.item.toggleable &&
              !canOpenWorkspace() &&
              Boolean(props.item.installCommand)
            }
          >
            <ToneButton
              variant="primary"
              testID="plugin-detail-copy-btn"
              label={
                copied()
                  ? t("settings.plugins.action.copied")
                  : t("settings.plugins.action.copyInstall")
              }
              onPress={() => void copyCommand(props.item.installCommand!)}
            />
          </If>
        </View>
      </View>

      {/* Sandbox Permission Review Modal */}
      <ToneDialog
        open={permDialogOpen()}
        testID="plugin-permission-dialog"
        title={
          isZh()
            ? `权限审查 · ${props.item.title}`
            : `Permission Review · ${props.item.title}`
        }
        onClose={() => permDialogOpen.set(false)}
        footer={
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              testID="plugin-permission-cancel-btn"
              label={isZh() ? "关闭" : "Close"}
              onPress={() => permDialogOpen.set(false)}
            />
            <If when={props.item.toggleable}>
              <ToneButton
                variant="primary"
                size="sm"
                testID="plugin-permission-confirm-btn"
                label={
                  props.item.enabled
                    ? isZh()
                      ? "确认停用插件"
                      : "Disable Plugin"
                    : isZh()
                      ? "确认授权并启用"
                      : "Approve & Enable"
                }
                onPress={() => {
                  permDialogOpen.set(false);
                  props.onToggle?.(props.item, !props.item.enabled);
                }}
              />
            </If>
          </View>
        }
      >
        <View class="gap-3">
          <View class="flex-row items-center justify-between rounded-[10px] bg-tint-field px-3 py-2.5">
            <View class="gap-0.5">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "风险分级" : "Risk Level"}</Text>
              <Text class="text-base font-medium text-foreground">{props.item.securityLabel}</Text>
            </View>
            <ToneBadge
              label={inferRiskLevel(props.item, isZh()).label}
              tone={inferRiskLevel(props.item, isZh()).tone}
            />
          </View>

          <View class="rounded-[10px] border border-border bg-surface p-3 gap-2">
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "网络策略" : "Network Policy"}</Text>
              <Text testID="plugin-perm-network" class="text-base font-mono text-foreground">
                {inferNetworkPolicyLabel(props.item, isZh())}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "文件与空间范围" : "Space & File Scopes"}</Text>
              <Text testID="plugin-perm-scopes" class="text-base font-mono text-foreground">
                {props.item.scopes?.length ? props.item.scopes.join(", ") : isZh() ? "当前 Space 隔离沙箱" : "Active Space sandbox only"}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "UI 声明式插槽" : "Declarative UI Slots"}</Text>
              <Text testID="plugin-perm-slots" class="text-base font-mono text-foreground">
                {props.item.uiSlots?.length ? props.item.uiSlots.join(", ") : isZh() ? "无 UI 插槽声明" : "No UI slots declared"}
              </Text>
            </View>
          </View>

          <If when={Boolean(props.item.tools && props.item.tools.length > 0)}>
            <View class="gap-1.5">
              <Text class="text-sm font-medium text-ink-secondary">
                {isZh() ? "声明工具列表" : "Declared Tools"}
              </Text>
              <View class="rounded-[10px] border border-border bg-surface overflow-hidden">
                <Each of={props.item.tools ?? []} key={(tool) => tool.name}>
                  {(tool, idx) => (
                    <View
                      class={`px-3 py-2 flex-row items-center justify-between gap-2 ${
                        idx() < (props.item.tools?.length ?? 0) - 1 ? "border-b border-border" : ""
                      }`}
                    >
                      <Text class="text-base font-mono text-foreground truncate">{tool().name}</Text>
                      <ToneBadge
                        label={tool().risk === "write_requires_approval" ? (isZh() ? "写操作 · 需审批" : "Write · HITL") : (isZh() ? "只读" : "Read-only")}
                        tone={tool().risk === "write_requires_approval" ? "warning" : "neutral"}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </ToneDialog>

      {/* 4-Column Specs Strip: Developer / Version / Runtime / Security */}
      <View
        style={G2}
        class="rounded-lg bg-surface border border-border flex-row overflow-hidden"
      >
        <View class="flex-1 px-4 py-3 border-r border-border gap-1">
          <Text class="text-sm text-ink-tertiary">{t("settings.plugins.detail.specDeveloper")}</Text>
          <Text testID="plugin-detail-spec-developer" class="text-base font-medium text-foreground truncate">
            {props.item.developer}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-1">
          <Text class="text-sm text-ink-tertiary">{t("settings.plugins.detail.specVersion")}</Text>
          <Text class="text-base font-medium text-foreground tabular-nums truncate">
            {props.item.version}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-1">
          <Text class="text-sm text-ink-tertiary">{t("settings.plugins.detail.specRuntime")}</Text>
          <Text class="text-base font-medium text-foreground truncate">
            {props.item.runtimeLabel}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 gap-1">
          <Text class="text-sm text-ink-tertiary">{t("settings.plugins.detail.specSecurity")}</Text>
          <Text class="text-base font-medium text-foreground truncate">
            {props.item.securityLabel}
          </Text>
        </View>
      </View>

      {/* Overview */}
      <View class="gap-2">
        <Text class="text-lg font-semibold text-foreground">
          {t("settings.plugins.detail.overview")}
        </Text>
        <Text class="text-base text-ink-secondary leading-relaxed">{props.item.summary}</Text>
      </View>

      {/* Declarative Language Pack Specimen & Coverage */}
      <If when={props.item.kind === "locale" && Boolean(props.item.localePack)}>
        <LocalePackDetailSection pack={props.item.localePack!} />
      </If>

      {/* MCP Interactive Inspector & Tool Playground */}
      <If when={props.item.kind === "mcp" && Boolean(props.item.mcpServer)}>
        <McpInspectorSection
          server={props.item.mcpServer!}
          spaceId={props.spaceId}
          onEdit={(server) => props.onEditMcp?.(server)}
          onServerUpdated={(server) => props.onMcpUpdated?.(server)}
          onDeleted={(serverId) => props.onMcpDeleted?.(serverId)}
        />
      </If>

      {/* AI Skill Interactive Inspector & Live Security Rescan */}
      <If when={props.item.kind === "skill" && Boolean(props.item.skillRecord)}>
        <SkillInspectorSection
          skill={props.item.skillRecord!}
          onEdit={(skill) => props.onEditSkill?.(skill)}
          onDeleted={(skillId) => props.onSkillDeleted?.(skillId)}
        />
      </If>

      {/* Core Module: Highlights, Capabilities & Space Scope */}
      <If when={props.item.kind === "core"}>
        <View class="gap-5">
          <If when={Boolean(props.item.highlights && props.item.highlights.length > 0)}>
            <View class="gap-2.5">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.plugins.detail.highlights")}
              </Text>
              <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2.5">
                <Each of={props.item.highlights ?? []} key={(h) => h}>
                  {(bullet) => (
                    <View class="flex-row items-start gap-2.5">
                      <View class="pt-0.5">
                        <ToneIcon name="check" size={14} class="tint-ink-secondary" />
                      </View>
                      <Text class="flex-1 text-base text-foreground">{bullet()}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <If
            when={Boolean(
              (props.item.capabilities && props.item.capabilities.length > 0) ||
                (props.item.uiSlots && props.item.uiSlots.length > 0),
            )}
          >
            <View class="gap-2.5">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.plugins.detail.slotsAndCaps")}
              </Text>
              <View class="flex-row flex-wrap gap-2">
                <Each of={props.item.capabilities ?? []} key={(c) => `cap:${c}`}>
                  {(cap) => <ToneBadge label={cap()} tone="neutral" />}
                </Each>
                <Each of={props.item.uiSlots ?? []} key={(s) => `slot:${s}`}>
                  {(slot) => <ToneBadge label={slot()} tone="accent" />}
                </Each>
              </View>
            </View>
          </If>

          <If when={Boolean(props.item.securityNote)}>
            <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-1.5">
              <Text class="text-base font-medium text-foreground">
                {t("settings.plugins.detail.supplyChain")}
              </Text>
              <Text class="text-sm text-ink-secondary">{props.item.securityNote}</Text>
            </View>
          </If>
        </View>
      </If>

      {/* Sidecar Extension: Exposed Tools, Resources/Scopes, Vault Secrets */}
      <If when={props.item.kind === "plugin"}>
        <View class="gap-5">
          <If when={Boolean(props.item.tools && props.item.tools.length > 0)}>
            <View testID="plugin-detail-tools" class="gap-2.5">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.plugins.detail.tools")}
              </Text>
              <View
                style={G2}
                class="rounded-lg bg-surface border border-border overflow-hidden"
              >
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
            </View>
          </If>

          <If
            when={Boolean(
              props.item.resourceEnvelope ||
                (props.item.scopes && props.item.scopes.length > 0) ||
                (props.item.publicRoutes && props.item.publicRoutes.length > 0),
            )}
          >
            <View class="gap-2.5">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.plugins.detail.runtimeAndScopes")}
              </Text>
              <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2.5">
                <If when={Boolean(props.item.resourceEnvelope)}>
                  <View class="flex-row items-center justify-between gap-4">
                    <Text class="text-sm text-ink-tertiary">
                      {t("settings.plugins.detail.resourceEnvelope")}
                    </Text>
                    <Text class="text-base font-mono text-foreground tabular-nums">
                      {props.item.resourceEnvelope}
                    </Text>
                  </View>
                </If>
                <If when={Boolean(props.item.scopes && props.item.scopes.length > 0)}>
                  <View class="flex-row items-center justify-between gap-4">
                    <Text class="text-sm text-ink-tertiary">
                      {t("settings.plugins.detail.scopes")}
                    </Text>
                    <Text class="text-base font-mono text-foreground">
                      {(props.item.scopes ?? []).join(", ")}
                    </Text>
                  </View>
                </If>
                <If when={Boolean(props.item.publicRoutes && props.item.publicRoutes.length > 0)}>
                  <View class="flex-row items-center justify-between gap-4">
                    <Text class="text-sm text-ink-tertiary">
                      {t("settings.plugins.detail.publicRoutes")}
                    </Text>
                    <Text class="text-base font-mono text-foreground">
                      {(props.item.publicRoutes ?? []).join(", ")}
                    </Text>
                  </View>
                </If>
              </View>
            </View>
          </If>

          <If when={Boolean(props.item.vaultSecrets && props.item.vaultSecrets.length > 0)}>
            <View class="gap-2.5">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.plugins.detail.vaultSecrets")}
              </Text>
              <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2">
                <Each of={props.item.vaultSecrets ?? []} key={(s) => s.key}>
                  {(sec) => (
                    <View class="gap-0.5">
                      <Text class="text-base font-mono font-medium text-foreground">
                        {sec().key} · {sec().label}
                      </Text>
                      <Text class="text-sm text-ink-secondary">{sec().description}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </If>

      {/* Declarative Template: Included Data Models */}
      <If when={props.item.kind === "template" && Boolean(props.item.dataModels && props.item.dataModels.length > 0)}>
        <View testID="plugin-detail-models" class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.dataModels")}
          </Text>
          <View class="flex-row gap-3">
            <Each of={props.item.dataModels ?? []} key={(m) => m.tableName}>
              {(model) => (
                <View
                  style={G2}
                  class="flex-1 min-w-0 rounded-lg bg-surface border border-border p-3.5 gap-1"
                >
                  <Text class="text-base font-semibold text-foreground truncate">
                    {model().label}
                  </Text>
                  <Text class="text-sm font-mono text-ink-tertiary truncate">
                    {model().tableName}
                  </Text>
                  <Text class="text-sm text-ink-secondary tabular-nums pt-1">
                    {t("settings.plugins.detail.fieldCount", { count: model().fieldCount })}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Tone Theme: 5-Color Visual Palette Strip */}
      <If when={props.item.kind === "theme" && Boolean(props.item.paletteSwatches && props.item.paletteSwatches.length > 0)}>
        <View testID="plugin-detail-palette" class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.palettePreview")}
          </Text>
          <View class="flex-row gap-2.5">
            <Each of={props.item.paletteSwatches ?? []} key={(s) => s.token}>
              {(swatch) => (
                <View
                  style={G2}
                  class="flex-1 min-w-0 rounded-lg bg-surface border border-border overflow-hidden"
                >
                  <View
                    style={{ backgroundColor: swatch().hex, height: 48 }}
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
        </View>
      </If>

      {/* Local CLI Harness Info */}
      <If when={props.item.kind === "harness"}>
        <View class="gap-3">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.harnessInfo")}
          </Text>
          <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2.5">
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.detail.harnessCommand")}
              </Text>
              <Text class="text-base font-mono text-foreground">{props.item.harnessCommand}</Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.detail.harnessProtocol")}
              </Text>
              <Text class="text-base font-mono text-foreground">
                {props.item.harnessTier ?? "L1"} ACP
              </Text>
            </View>
            <If when={Boolean(props.item.securityNote)}>
              <Text class="text-sm text-ink-secondary pt-1">{props.item.securityNote}</Text>
            </If>
          </View>
        </View>
      </If>

      {/* Sidecar Deployment Command & Guidance */}
      <If
        when={
          props.item.kind === "plugin" &&
          !props.item.toggleable &&
          Boolean(props.item.installCommand)
        }
      >
        <View testID="plugin-detail-install-box" class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.quickInstall")}
          </Text>
          <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-3">
            <View class="flex-row items-center justify-between gap-3">
              <Text class="flex-1 text-base font-mono text-foreground">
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
            <Text class="text-sm text-ink-secondary leading-relaxed">
              {t("settings.plugins.detail.sidecarDeployHint")}
            </Text>
          </View>
        </View>
      </If>

      {/* Supply Chain Verification (for Official Registry entries) */}
      <If when={Boolean(props.item.supplyChain)}>
        <View class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.supplyChain")}
          </Text>
          <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2">
            <If when={Boolean(props.item.securityNote)}>
              <Text class="text-sm text-ink-secondary">{props.item.securityNote}</Text>
            </If>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.detail.signature")}
              </Text>
              <Text class="text-base font-mono text-foreground">
                {props.item.supplyChain!.signature}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.plugins.detail.packageSize")}
              </Text>
              <Text class="text-base font-mono text-foreground tabular-nums">
                {formatPackageBytes(props.item.supplyChain!.sizeBytes)}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-sm text-ink-tertiary">SHA-256</Text>
              <Text class="text-sm font-mono text-ink-secondary truncate">
                {props.item.supplyChain!.sha256.slice(0, 24)}…
              </Text>
            </View>
          </View>
        </View>
      </If>

      {/* Related Plugins */}
      <If when={relatedItems().length > 0}>
        <View class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.related")}
          </Text>
          <View class="flex-row gap-3">
            <Each of={relatedItems()} key={(r) => r.id}>
              {(rel) => (
                <Button
                  testID={`plugin-related-${rel().slug}`}
                  accessibilityLabel={rel().title}
                  style={{ ...G2, ...AGENT_MOTION.hover }}
                  onPress={() => props.onSelectPlugin(rel())}
                  class="flex-1 min-w-0 rounded-lg bg-surface border border-border hover:bg-tint-field p-3 flex-row items-center gap-3"
                >
                  <PluginIcon
                    id={rel().id}
                    slug={rel().slug}
                    moduleId={rel().moduleId}
                    iconKey={rel().iconKey}
                    category={rel().kind}
                    glyph={rel().localePack?.scriptGlyph}
                    active={rel().localePack?.isActive}
                    size="sm"
                  />
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base font-medium text-foreground truncate">
                      {rel().title}
                    </Text>
                    <Text class="text-sm text-ink-tertiary truncate">
                      {rel().runtimeLabel}
                    </Text>
                  </View>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
