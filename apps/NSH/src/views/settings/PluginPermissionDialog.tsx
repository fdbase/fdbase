/**
 * PluginPermissionDialog — ManifestV2 permission review modal extracted from
 * `PluginsSettingsPane.tsx` so the store pane stays well under its line-count ratchet.
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { ToneButton, ToneDialog } from "../../ui";

export interface PluginPermissionDialogProps {
  item: StorePluginItem | null;
  onClose: () => void;
  onConfirm: (item: StorePluginItem) => void;
}

export function PluginPermissionDialog(props: PluginPermissionDialogProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  return (
    <ToneDialog
      open={props.item !== null}
      testID="plugin-permission-dialog"
      title={
        props.item
          ? isZh()
            ? `权限确认 · ${props.item.title}`
            : `Permission Review · ${props.item.title}`
          : isZh()
            ? "权限确认"
            : "Permission Review"
      }
      description={
        isZh()
          ? "安装前请核对权限范围与声明工具；写操作需人工审批。"
          : "Review scopes and declared tools before installing; write actions require approval."
      }
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="secondary"
            size="sm"
            testID="plugin-permission-cancel-btn"
            label={isZh() ? "取消" : "Cancel"}
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            size="sm"
            testID="plugin-permission-confirm-btn"
            label={isZh() ? "确认授权并安装" : "Approve & Install"}
            onPress={() => {
              const target = props.item;
              props.onClose();
              if (target) props.onConfirm(target);
            }}
          />
        </View>
      }
    >
      <If when={props.item !== null}>
        <View class="gap-2.5">
          <View class="flex-row items-center justify-between">
            <Text class="text-sm text-ink-tertiary">
              {isZh() ? "运行时与安全等级" : "Runtime & Security Tier"}
            </Text>
            <Text class="text-base font-mono text-foreground">
              {props.item!.runtimeLabel} · {props.item!.securityLabel}
            </Text>
          </View>
          <View class="flex-row items-center justify-between">
            <Text class="text-sm text-ink-tertiary">
              {isZh() ? "空间与文件权限" : "Space & File Scopes"}
            </Text>
            <Text class="text-base font-mono text-foreground">
              {props.item!.scopes && props.item!.scopes!.length > 0
                ? props.item!.scopes!.join(", ")
                : isZh()
                  ? "仅当前 Space 隔离沙箱"
                  : "Current Space Isolated Sandbox"}
            </Text>
          </View>
          <View class="flex-row items-center justify-between">
            <Text class="text-sm text-ink-tertiary">
              {isZh() ? "UI 声明式插槽" : "Declarative UI Slots"}
            </Text>
            <Text class="text-base font-mono text-foreground">
              {props.item!.uiSlots && props.item!.uiSlots!.length > 0
                ? props.item!.uiSlots!.join(", ")
                : isZh()
                  ? "无 UI 插槽声明"
                  : "No UI slots declared"}
            </Text>
          </View>
        </View>
      </If>
    </ToneDialog>
  );
}
