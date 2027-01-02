/**
 * PluginDetailColophon — Whisper-quiet Book Colophon (书尾落款) anchored at the bottom of
 * `PluginDetailView`.
 *
 * - Built-in Core modules & Theme packs: refined single-line footer with quiet ID, version,
 *   and an unobtrusive `Permissions & Security ›` button (eliminating repetitive boilerplate).
 * - Official Language Packs & Third-Party Extensions: compact verifiable supply-chain
 *   credentials (repository URL, Ed25519 signature, SHA-256 digest, local pack path).
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`) and the
 * Two-Tier Weight Charter (zero `font-semibold`/`font-bold`, zero weighted `text-ink-tertiary`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { formatPackageBytes, type StorePluginItem } from "../../lib/pluginCatalog";
import { ToneBadge, ToneButton, ToneDialog, ToneIcon } from "../../ui";
import { AGENT_MOTION } from "../agent/motionPresets";
import { SettingsHiddenDetail } from "./SettingsVisualCards";

export interface PluginDetailColophonProps {
  item: StorePluginItem;
  showPermissionsTrigger?: boolean;
  onOpenPermissions?: () => void;
}

export function PluginDetailColophon(props: PluginDetailColophonProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const localePack = () => (props.item.kind === "locale" ? props.item.localePack ?? null : null);
  const supplyChain = () => props.item.supplyChain ?? null;
  const hasSupplyDetails = () => localePack() !== null || supplyChain() !== null;

  return (
    <View testID="plugin-detail-colophon" class="mt-8 pt-5 border-t border-border gap-3">
      {/* Compact Verifiable Supply-Chain Details (only for downloadable packages / packs) */}
      <If when={hasSupplyDetails()}>
        <View class="gap-2 pb-2">
          <If when={localePack() !== null}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">BCP 47</Text>
              <Text class="text-xs font-mono text-ink-secondary">
                {localePack()!.bcp47}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.plugins.detail.packageSize")}
              </Text>
              <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                {formatPackageBytes(localePack()!.sizeBytes)}
              </Text>
            </View>

            <If when={Boolean(localePack()!.downloadUrl)}>
              <View class="flex-row items-center justify-between gap-4">
                <Text class="text-xs text-ink-tertiary">
                  {isZh() ? "官方仓库源" : "Repository URL"}
                </Text>
                <SettingsHiddenDetail
                  testID="plugin-detail-locale-source-url"
                  label={isZh() ? "官方 HTTPS 源" : "Official HTTPS Source"}
                  value={localePack()!.downloadUrl ?? ""}
                  icon="globe"
                />
              </View>
            </If>

            <If when={Boolean(localePack()!.sha256)}>
              <View class="flex-row items-center justify-between gap-4">
                <Text class="text-xs text-ink-tertiary">SHA-256</Text>
                <SettingsHiddenDetail
                  testID="plugin-detail-locale-sha256"
                  label={
                    localePack()!.sha256
                      ? `${localePack()!.sha256!.slice(0, 12)}…`
                      : "SHA-256"
                  }
                  value={localePack()!.sha256 ?? ""}
                  icon="shield"
                />
              </View>
            </If>

            <If when={Boolean(localePack()!.installed && localePack()!.filePath)}>
              <View class="flex-row items-center justify-between gap-4">
                <Text class="text-xs text-ink-tertiary">
                  {isZh() ? "本地路径" : "Disk Path"}
                </Text>
                <SettingsHiddenDetail
                  testID="plugin-detail-locale-filepath"
                  label={isZh() ? "本地语言包文件" : "Local Pack File"}
                  value={localePack()!.filePath ?? ""}
                  icon="folder"
                />
              </View>
            </If>
          </If>

          <If when={supplyChain() !== null}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.plugins.detail.signature")}
              </Text>
              <Text class="text-xs font-mono text-ink-secondary">
                {supplyChain()!.signature}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">SHA-256</Text>
              <SettingsHiddenDetail
                testID="plugin-detail-supply-sha256"
                label={`${supplyChain()!.sha256.slice(0, 12)}…`}
                value={supplyChain()!.sha256}
                icon="shield"
              />
            </View>
          </If>
        </View>
      </If>

      {/* Single-Line Refined Colophon Footer */}
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-row items-center gap-1.5 flex-wrap min-w-0">
          <Text class="text-xs font-mono text-ink-tertiary">
            {localePack()?.pluginId ?? props.item.id}
          </Text>
          <Text class="text-xs text-ink-tertiary">·</Text>
          <Text class="text-xs text-ink-tertiary">{props.item.developer}</Text>
          <Text class="text-xs text-ink-tertiary">·</Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">{props.item.version}</Text>
        </View>

        <If when={Boolean(props.showPermissionsTrigger && props.onOpenPermissions)}>
          <Button
            testID="plugin-detail-permissions-btn"
            accessibilityLabel={isZh() ? "权限与安全" : "Permissions & Security"}
            style={AGENT_MOTION.hover}
            onPress={() => props.onOpenPermissions?.()}
            class="flex-row items-center gap-1 px-2 py-1 rounded-full bg-transparent hover:bg-tint-field shrink-0"
          >
            <ToneIcon name="shield" size={12} class="tint-ink-tertiary" />
            <Text class="text-xs text-ink-secondary">
              {isZh() ? "权限与安全" : "Permissions"}
            </Text>
            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
          </Button>
        </If>
      </View>
    </View>
  );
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

export interface PluginDetailPermissionModalProps {
  item: StorePluginItem;
  open: boolean;
  inheritedDisabled: boolean;
  onClose: () => void;
  onApproveInstall: (item: StorePluginItem) => void;
}

export function PluginDetailPermissionModal(
  props: PluginDetailPermissionModalProps,
): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");

  return (
    <ToneDialog
      open={props.open}
      testID="plugin-permission-dialog"
      title={isZh() ? `权限审查 · ${props.item.title}` : `Permission Review · ${props.item.title}`}
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="secondary"
            size="sm"
            testID="plugin-permission-cancel-btn"
            label={isZh() ? "关闭" : "Close"}
            onPress={props.onClose}
          />
          <If when={!props.item.installed && !props.inheritedDisabled}>
            <ToneButton
              variant="primary"
              size="sm"
              testID="plugin-permission-confirm-btn"
              label={isZh() ? "确认授权并安装" : "Approve & Install"}
              onPress={() => {
                props.onClose();
                props.onApproveInstall(props.item);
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
            <Text class="text-base text-foreground">{props.item.securityLabel}</Text>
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
            <Text class="text-sm text-ink-tertiary">
              {isZh() ? "文件与空间范围" : "Space & File Scopes"}
            </Text>
            <Text testID="plugin-perm-scopes" class="text-base font-mono text-foreground">
              {props.item.scopes?.length
                ? props.item.scopes.join(", ")
                : isZh()
                  ? "当前 Space 隔离沙箱"
                  : "Active Space sandbox only"}
            </Text>
          </View>
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-sm text-ink-tertiary">
              {isZh() ? "UI 声明式插槽" : "Declarative UI Slots"}
            </Text>
            <Text testID="plugin-perm-slots" class="text-base font-mono text-foreground">
              {props.item.uiSlots?.length
                ? props.item.uiSlots.join(", ")
                : isZh()
                  ? "无额外界面插槽"
                  : "None"}
            </Text>
          </View>
        </View>
      </View>
    </ToneDialog>
  );
}
