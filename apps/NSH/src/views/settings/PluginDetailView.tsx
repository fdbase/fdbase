/**
 * PluginDetailView — Single unified VS Code-inspired detail page for EVERY plugin kind
 * (Core parent, Core child, Third-party extension, Theme pack, and Language pack).
 *
 * Structure (100% consistent across all plugins):
 * 1. Top Breadcrumb Bar (supports recursive `Store / Parent / Child` navigation)
 * 2. Unified Hero Header (Icon, Title, Tagline, Developer + Permissions + Install/Uninstall CTA)
 * 3. 4-Column Specs Strip (Developer / Version / Type / Security)
 * 4. Overview & Highlights
 * 5. Included Sub-Plugins (for parent plugins — renders the exact same `PluginStoreCard`)
 * 6. Configuration Section (`PluginDetailConfigSection`)
 * 7. Supply Chain & Security Metadata
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  formatPackageBytes,
  resolveChildPlugins,
  resolveParentPlugin,
  type StorePluginItem,
  type StorePluginKind,
} from "../../lib/pluginCatalog";
import { PluginIcon, ToneBadge, ToneButton, ToneDialog, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";
import { PluginDetailConfigSection } from "./PluginDetailConfigSection";
import { PluginStoreCard } from "./PluginStoreCard";

export interface PluginDetailViewProps {
  item: StorePluginItem;
  allItems: StorePluginItem[];
  busy?: boolean;
  isBusy: (id: string) => boolean;
  onBack: () => void;
  onBackToRoot: () => void;
  onSelectPlugin: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onUninstall: (item: StorePluginItem) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onHotReload?: () => void;
  hotReloading?: boolean;
  hotReloadStatus?: string;
  onApplyTheme?: (item: StorePluginItem) => void;
  onApplyLocale?: (item: StorePluginItem) => void;
}

function categoryBreadcrumbLabel(kind: StorePluginKind): string {
  switch (kind) {
    case "core":
      return t("settings.plugins.tab.core");
    case "plugin":
      return t("settings.plugins.tab.plugin");
    case "theme":
      return t("settings.plugins.tab.theme");
    case "locale":
      return t("settings.plugins.tab.locale");
  }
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
  return {
    label: isZh ? "低风险 · 沙箱隔离" : "Low Risk · Sandboxed",
    tone: "neutral",
  };
}

interface ChildCardRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

function pairChildRows(list: readonly StorePluginItem[]): ChildCardRow[] {
  const rows: ChildCardRow[] = [];
  for (let i = 0; i < list.length; i += 2) {
    const left = list[i];
    const right = list[i + 1] ?? null;
    rows.push({
      key: right ? `${left.id}::${right.id}` : `${left.id}::single`,
      left,
      right,
    });
  }
  return rows;
}

export function PluginDetailView(props: PluginDetailViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const permDialogOpen = signal(false);

  const parentPlugin = () => resolveParentPlugin(props.item, props.allItems);
  const childPlugins = () => resolveChildPlugins(props.item, props.allItems);
  const installedChildCount = () => childPlugins().filter((c) => c.installed).length;
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const isActivePack = () =>
    Boolean(props.item.isActiveTheme || props.item.localePack?.isActive);

  const uninstallGuardTooltip = (): string | undefined => {
    if (props.item.canUninstall) return undefined;
    if (props.item.kind === "locale") return t("settings.plugins.locale.lastLocaleGuard");
    if (props.item.kind === "theme") {
      return isZh() ? "至少需保留一个已安装主题" : "Keep at least one installed theme";
    }
    return undefined;
  };

  return (
    <View testID="plugin-detail-view" class="gap-6 pb-8">
      {/* 1. Top Breadcrumb Bar (supports Store / Parent / Child) */}
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <Button
            testID="plugin-detail-back"
            accessibilityLabel={t("settings.plugins.action.backToStore")}
            style={AGENT_MOTION.hover}
            onPress={() => props.onBack()}
            class="flex-row items-center gap-1.5 px-2.5 h-8 rounded-sm bg-tint-field hover:bg-tint-strong shrink-0"
          >
            <ToneIcon name="chevron-left" size={14} class="tint-foreground" />
            <Text class="text-sm font-medium text-foreground">
              {parentPlugin()
                ? isZh()
                  ? "返回上级"
                  : "Back"
                : t("settings.plugins.action.backToStore")}
            </Text>
          </Button>

          <If
            when={parentPlugin() !== null}
            else={
              <View class="flex-row items-center gap-2 min-w-0">
                <Text class="text-sm text-ink-tertiary">/</Text>
                <Text testID="plugin-detail-breadcrumb-group" class="text-sm text-ink-secondary truncate">
                  {categoryBreadcrumbLabel(props.item.kind)}
                </Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Text class="text-sm text-ink-tertiary">/</Text>
              <Button
                testID="plugin-detail-breadcrumb-root"
                onPress={() => props.onBackToRoot()}
                class="px-1.5 py-0.5 rounded-sm bg-transparent hover:bg-tint-field shrink-0"
              >
                <Text class="text-sm text-ink-secondary">
                  {t("settings.plugins.storeTitle")}
                </Text>
              </Button>
              <Text class="text-sm text-ink-tertiary">/</Text>
              <Button
                testID="plugin-detail-breadcrumb-parent"
                onPress={() => {
                  const p = parentPlugin();
                  if (p) props.onSelectPlugin(p);
                }}
                class="px-1.5 py-0.5 rounded-sm bg-transparent hover:bg-tint-field shrink-0"
              >
                <Text class="text-sm text-ink-secondary truncate">
                  {parentPlugin()?.title ?? ""}
                </Text>
              </Button>
              <Text class="text-sm text-ink-tertiary">/</Text>
              <Text class="text-sm font-medium text-foreground truncate">
                {props.item.title}
              </Text>
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-2 shrink-0">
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
              label={
                props.hotReloading
                  ? isZh()
                    ? "重载中…"
                    : "Reloading…"
                  : isZh()
                    ? "热重载"
                    : "Hot Reload"
              }
              onPress={() => props.onHotReload?.()}
            />
          </If>
        </View>
      </View>

      {/* 2. Unified Hero Header */}
      <View class="flex-row items-start justify-between gap-5">
        <View class="flex-1 min-w-0 flex-row items-start gap-4">
          <PluginIcon
            id={props.item.id}
            slug={props.item.slug}
            moduleId={props.item.moduleId}
            iconKey={props.item.iconKey}
            category={props.item.kind}
            glyph={props.item.localePack?.scriptGlyph}
            active={isActivePack()}
            size="lg"
          />
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text testID="plugin-detail-title" class="text-2xl font-semibold text-foreground">
                {props.item.title}
              </Text>
              <If when={isActivePack()}>
                <ToneBadge label={isZh() ? "使用中" : "Active"} tone="accent" />
              </If>
              <If when={props.item.installed && !isActivePack() && !isInheritedOff()}>
                <ToneBadge label={t("settings.plugins.tab.installed")} tone="success" />
              </If>
              <If when={isInheritedOff()}>
                <ToneBadge label={isZh() ? "随父插件卸载" : "Parent uninstalled"} tone="warning" />
              </If>
            </View>
            <Text class="text-base text-ink-secondary">{props.item.tagline}</Text>
            <Text testID="plugin-detail-developer" class="text-sm text-ink-tertiary pt-0.5">
              {t("settings.plugins.detail.developerLine", { developer: props.item.developer })} · {props.item.version}
            </Text>
          </View>
        </View>

        {/* Unified Action Bar: Permissions + Install / Uninstall */}
        <View class="shrink-0 flex-row items-center gap-2 pt-1">
          <ToneButton
            variant="secondary"
            testID="plugin-detail-permissions-btn"
            label={isZh() ? "权限审查" : "Permissions"}
            onPress={() => permDialogOpen.set(true)}
          />

          <If
            when={props.item.installed}
            else={
              <ToneButton
                variant="primary"
                testID="plugin-detail-install-btn"
                busy={Boolean(props.busy)}
                disabled={Boolean(props.busy) || isInheritedOff()}
                tooltip={
                  isInheritedOff()
                    ? isZh()
                      ? "请先安装父插件"
                      : "Install the parent plugin first"
                    : undefined
                }
                label={t("settings.plugins.locale.install")}
                onPress={() => props.onInstall(props.item)}
              />
            }
          >
            <ToneButton
              variant="secondary"
              testID="plugin-detail-uninstall-btn"
              busy={Boolean(props.busy)}
              disabled={Boolean(props.busy) || !props.item.canUninstall}
              tooltip={uninstallGuardTooltip()}
              label={t("settings.plugins.locale.uninstall")}
              onPress={() => props.onUninstall(props.item)}
            />
          </If>
        </View>
      </View>

      {/* Sandbox Permission Review Modal */}
      <ToneDialog
        open={permDialogOpen()}
        testID="plugin-permission-dialog"
        title={isZh() ? `权限审查 · ${props.item.title}` : `Permission Review · ${props.item.title}`}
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
            <If when={!props.item.installed && !isInheritedOff()}>
              <ToneButton
                variant="primary"
                size="sm"
                testID="plugin-permission-confirm-btn"
                label={isZh() ? "确认授权并安装" : "Approve & Install"}
                onPress={() => {
                  permDialogOpen.set(false);
                  props.onInstall(props.item);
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
                {props.item.scopes?.length
                  ? props.item.scopes.join(", ")
                  : isZh()
                    ? "当前 Space 隔离沙箱"
                    : "Active Space sandbox only"}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "UI 声明式插槽" : "Declarative UI Slots"}</Text>
              <Text testID="plugin-perm-slots" class="text-base font-mono text-foreground">
                {props.item.uiSlots?.length
                  ? props.item.uiSlots.join(", ")
                  : isZh()
                    ? "无 UI 插槽声明"
                    : "No UI slots declared"}
              </Text>
            </View>
          </View>
        </View>
      </ToneDialog>

      {/* 3. Unified 4-Column Specs Strip */}
      <View style={G2} class="rounded-lg bg-surface border border-border flex-row overflow-hidden">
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

      {/* 4. Overview & Highlights */}
      <View class="gap-3">
        <Text class="text-lg font-semibold text-foreground">
          {t("settings.plugins.detail.overview")}
        </Text>
        <Text class="text-base text-ink-secondary leading-relaxed">{props.item.summary}</Text>

        <If when={Boolean(props.item.highlights && props.item.highlights.length > 0)}>
          <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2.5 mt-1">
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
        </If>
      </View>

      {/* 5. Recursive Sub-Plugins Section (for Parent Plugins — reuses exact same PluginStoreCard) */}
      <If when={childPlugins().length > 0}>
        <View testID="plugin-detail-children" class="gap-3">
          <View class="flex-row items-baseline justify-between gap-2 pb-2 border-b border-border">
            <Text class="text-lg font-semibold text-foreground">
              {isZh() ? "包含的子插件" : "Included Sub-Plugins"}
            </Text>
            <Text class="text-sm text-ink-tertiary tabular-nums">
              {isZh()
                ? `已安装 ${installedChildCount()} / ${childPlugins().length}`
                : `${installedChildCount()} / ${childPlugins().length} installed`}
            </Text>
          </View>

          <If when={!props.item.installed}>
            <View class="rounded-lg border border-border bg-tint-field/60 px-3.5 py-2.5">
              <Text class="text-sm text-ink-secondary">
                {isZh()
                  ? "此父插件当前未安装；安装后以下已安装的子插件将一并恢复生效。"
                  : "This parent plugin is not installed; once installed, its sub-plugins become active."}
              </Text>
            </View>
          </If>

          <View class="gap-2.5">
            <Each of={pairChildRows(childPlugins())} key={(row) => row.key}>
              {(row) => (
                <View class="flex-row gap-3 items-stretch">
                  <PluginStoreCard
                    item={row().left}
                    busy={props.isBusy(row().left.id)}
                    onSelect={props.onSelectPlugin}
                    onInstall={props.onInstall}
                    onUninstall={props.onUninstall}
                  />
                  <If when={row().right !== null} else={<View class="flex-1 min-w-0" />}>
                    <PluginStoreCard
                      item={row().right!}
                      busy={props.isBusy(row().right!.id)}
                      onSelect={props.onSelectPlugin}
                      onInstall={props.onInstall}
                      onUninstall={props.onUninstall}
                    />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* 6. Unified Configuration Section */}
      <PluginDetailConfigSection
        item={props.item}
        parentPlugin={parentPlugin()}
        busy={props.busy}
        onSelectPlugin={props.onSelectPlugin}
        onInstall={props.onInstall}
        onOpenRoute={props.onOpenRoute}
        onApplyTheme={props.onApplyTheme}
        onApplyLocale={props.onApplyLocale}
      />

      {/* 7. Supply Chain & Security */}
      <If when={Boolean(props.item.supplyChain || props.item.securityNote)}>
        <View class="gap-2.5">
          <Text class="text-lg font-semibold text-foreground">
            {t("settings.plugins.detail.supplyChain")}
          </Text>
          <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-2">
            <If when={Boolean(props.item.securityNote)}>
              <Text class="text-sm text-ink-secondary">{props.item.securityNote}</Text>
            </If>
            <If when={Boolean(props.item.supplyChain)}>
              <View class="gap-1.5 pt-1">
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-sm text-ink-tertiary">
                    {t("settings.plugins.detail.signature")}
                  </Text>
                  <Text class="text-sm font-mono text-foreground">
                    {props.item.supplyChain!.signature}
                  </Text>
                </View>
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-sm text-ink-tertiary">
                    {t("settings.plugins.detail.packageSize")}
                  </Text>
                  <Text class="text-sm font-mono text-foreground tabular-nums">
                    {formatPackageBytes(props.item.supplyChain!.sizeBytes)}
                  </Text>
                </View>
                <View class="flex-row items-center justify-between gap-4">
                  <Text class="text-sm text-ink-tertiary">SHA-256</Text>
                  <Text class="text-xs font-mono text-ink-secondary truncate">
                    {props.item.supplyChain!.sha256.slice(0, 24)}…
                  </Text>
                </View>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
