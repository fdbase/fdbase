/**
 * Shared icon, label, and read-only memory footer primitives extracted from `WorkspaceContextMenu.tsx`.
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { tWorkspaceMemory } from "../../lib/i18n/locales/workspaceMemory";
import type { WorkspaceNode, WorkspaceNodeKind } from "../../lib/types";
import { ToneIcon, type ToneIconName } from "../../ui";
import { isToneIconName } from "../../ui/ToneIcon";
import { parseToneIconName } from "./chrome/IconPickerPopover";
import { defaultIconNameForWorkspaceKind } from "./workspaceData";

export function defaultIconForWorkspaceNodeKind(kind: WorkspaceNodeKind): ToneIconName {
  const mapped = defaultIconNameForWorkspaceKind(kind);
  return isToneIconName(mapped) ? mapped : "file-text";
}

export function defaultIconForWorkspaceNode(node: WorkspaceNode): ToneIconName {
  return defaultIconForWorkspaceNodeKind(node.node_kind);
}

export interface WorkspaceNodeIconProps {
  node: WorkspaceNode;
  selected?: boolean;
  size?: number;
  class?: string;
}

export function WorkspaceNodeIcon(props: WorkspaceNodeIconProps): JSX.Element {
  const iconName = (): ToneIconName => {
    const raw = props.node.icon?.trim();
    if (isToneIconName(raw)) return raw;
    return parseToneIconName(raw) ?? defaultIconForWorkspaceNode(props.node);
  };
  const iconClass = () =>
    `${props.selected ? "tint-foreground" : "tint-ink-tertiary"} ${props.class ?? ""}`.trim();
  return <ToneIcon name={iconName()} size={props.size ?? 14} class={iconClass()} />;
}

export function labelForWorkspaceKind(kind: WorkspaceNode["node_kind"]): string {
  switch (kind) {
    case "table": return t("workspace.kind.table");
    case "file": return t("workspace.kind.file");
    case "folder": return t("workspace.kind.folder");
    case "memory_projection_folder": return tWorkspaceMemory("workspace.kind.memoryFolder");
    case "memory_projection_file": return tWorkspaceMemory("workspace.kind.memoryFile");
    case "page": return t("workspace.kind.page");
    default: return kind || t("workspace.kind.page");
  }
}

export function aiPipelineLabel(): string {
  return resolvedLocale() === "en" ? "Run AI pipeline" : "运行 AI 管道";
}

export function ReadOnlyMemoryMetaFooter(props: { testID: string; editedTime: string }): JSX.Element {
  return (
    <View class="px-2.5 py-1 gap-0.5" testID={props.testID}>
      <View class="flex-row items-center gap-1.5">
        <ToneIcon name="lock" size={11} class="tint-ink-tertiary shrink-0" />
        <Text class="text-xs text-ink-tertiary">{tWorkspaceMemory("workspace.ctx.readOnlyProjection")}</Text>
      </View>
      <If when={Boolean(props.editedTime)}>
        <Text class="text-xs text-ink-tertiary tabular-nums">
          {t("workspace.ctx.lastEdited", { time: props.editedTime })}
        </Text>
      </If>
    </View>
  );
}
