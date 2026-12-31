/**
 * WorkspaceContextMenu — Native NSH `<ContextMenu closeOnPressOutside={false}>` for workspace tree rows.
 *
 * Shared by both secondary-click (right-click) on any tree row AND pressing the hover `...` button,
 * 1:1 aligned with Notion's clean grouped menu + right-aligned keyboard hints + footer metadata.
 */
import { type JSX, Text, View } from "nsh";
import { ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { t } from "../../lib/i18n";
import type { WorkspaceNode } from "../../lib/types";
import { MOTION, ToneIcon, type ToneIconName } from "../../ui";
import { formatShortDateTime } from "./workspaceData";

const KNOWN_TONE_ICONS: ReadonlySet<string> = new Set<ToneIconName>([
  "home",
  "book-open",
  "table-2",
  "folder",
  "brain",
  "message-square",
  "settings",
  "chevron-left",
  "chevron-right",
  "chevron-down",
  "panel-left",
  "panel-right",
  "search",
  "plus",
  "bell",
  "laptop",
  "users",
  "x",
  "check",
  "sun",
  "moon",
  "terminal",
  "git-branch",
  "mic",
  "file-text",
  "blocks",
  "refresh-cw",
  "store",
  "more-horizontal",
]);

export function defaultIconForWorkspaceNode(node: WorkspaceNode): ToneIconName {
  switch (node.node_kind) {
    case "folder":
      return "folder";
    case "table":
      return "table-2";
    case "file":
      return "file-text";
    default:
      return "book-open";
  }
}

export interface WorkspaceNodeIconProps {
  node: WorkspaceNode;
  selected?: boolean;
  size?: number;
}

/** Renders a node's custom Emoji, custom ToneIcon name (plain or `icon:<name>`), or kind-default monochrome ToneIcon. */
export function WorkspaceNodeIcon(props: WorkspaceNodeIconProps): JSX.Element {
  const customIcon = () => (props.node.icon ?? "").trim();
  const normalizedToneName = () => {
    const raw = customIcon();
    const candidate = raw.startsWith("icon:") ? raw.slice(5) : raw;
    return KNOWN_TONE_ICONS.has(candidate) ? (candidate as ToneIconName) : null;
  };
  const isEmoji = () => customIcon().length > 0 && normalizedToneName() === null;
  const iconSize = () => props.size ?? 14;
  const iconClass = () => (props.selected ? "tint-foreground" : "tint-ink-tertiary");

  return (
    <If
      when={isEmoji()}
      else={
        <ToneIcon
          name={normalizedToneName() ?? defaultIconForWorkspaceNode(props.node)}
          size={iconSize()}
          class={iconClass()}
        />
      }
    >
      <Text class="text-sm leading-none shrink-0">{customIcon()}</Text>
    </If>
  );
}

function labelForWorkspaceKind(kind: WorkspaceNode["node_kind"]): string {
  switch (kind) {
    case "table":
      return t("workspace.kind.table");
    case "file":
      return t("workspace.kind.file");
    case "folder":
      return t("workspace.kind.folder");
    default:
      return t("workspace.kind.page");
  }
}

export interface WorkspaceContextMenuProps {
  node: WorkspaceNode;
  open: boolean;
  kbEnabled: boolean;
  tablesEnabled: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  trigger: JSX.Element;
  onOpenChange: (open: boolean) => void;
  onTogglePin: (node: WorkspaceNode) => void;
  onCreateSubpage: (node: WorkspaceNode) => void;
  onCreateSubtable: (node: WorkspaceNode) => void;
  onUploadSubfile: (node: WorkspaceNode) => void;
  onCopyLink: (node: WorkspaceNode) => void;
  onDuplicate: (node: WorkspaceNode) => void;
  onRename: (node: WorkspaceNode) => void;
  onMoveTo: (node: WorkspaceNode) => void;
  onMoveUp: (node: WorkspaceNode) => void;
  onMoveDown: (node: WorkspaceNode) => void;
  onDelete: (node: WorkspaceNode) => void;
}

const MENU_ITEM_CLASS =
  "w-full flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus:bg-tint-field disabled:opacity-40";

export function WorkspaceContextMenu(props: WorkspaceContextMenuProps): JSX.Element {
  const editedTime = () => formatShortDateTime(props.node.updated_at);
  const canCreateChildren = () => props.node.node_kind !== "file";

  return (
    <ContextMenu
      open={props.open}
      closeOnPressOutside={false}
      offset={4}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupClass="w-[236px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
      onOpenChange={({ open }) => props.onOpenChange(open)}
      onCancel={() => props.onOpenChange(false)}
      trigger={props.trigger}
    >
      {/* Favorites toggle */}
      <MenuItem
        testID={`ctx-toggle-pin-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onTogglePin(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon
            name={props.node.is_pinned ? "x" : "check"}
            size={13}
            class="tint-ink-secondary shrink-0"
          />
          <Text class="text-sm text-foreground truncate">
            {props.node.is_pinned
              ? t("workspace.ctx.removeFavorite")
              : t("workspace.ctx.addFavorite")}
          </Text>
        </View>
      </MenuItem>

      {/* Create child nodes */}
      <If when={canCreateChildren() && (props.kbEnabled || props.tablesEnabled)}>
        <MenuSeparator class="h-[1px] bg-border my-1" />
        <If when={props.kbEnabled}>
          <MenuItem
            testID={`ctx-new-subpage-${props.node.id}`}
            class={MENU_ITEM_CLASS}
            onSelect={() => props.onCreateSubpage(props.node)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="book-open" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-foreground truncate">{t("workspace.newSubpage")}</Text>
            </View>
          </MenuItem>
        </If>
        <If when={props.tablesEnabled}>
          <MenuItem
            testID={`ctx-new-subtable-${props.node.id}`}
            class={MENU_ITEM_CLASS}
            onSelect={() => props.onCreateSubtable(props.node)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="table-2" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-foreground truncate">{t("workspace.newSubtable")}</Text>
            </View>
          </MenuItem>
        </If>
        <If when={props.kbEnabled}>
          <MenuItem
            testID={`ctx-upload-subfile-${props.node.id}`}
            class={MENU_ITEM_CLASS}
            onSelect={() => props.onUploadSubfile(props.node)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="file-text" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-foreground truncate">{t("workspace.uploadSubfile")}</Text>
            </View>
          </MenuItem>
        </If>
      </If>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Copy link / Duplicate / Rename / Move / Reorder */}
      <MenuItem
        testID={`ctx-copy-link-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onCopyLink(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="git-branch" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.copyLink")}</Text>
        </View>
      </MenuItem>

      <MenuItem
        testID={`ctx-duplicate-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onDuplicate(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="blocks" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.duplicate")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘D</Text>
      </MenuItem>

      <MenuItem
        testID={`ctx-rename-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onRename(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="file-text" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.rename")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘⇧R</Text>
      </MenuItem>

      <MenuItem
        testID={`ctx-move-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onMoveTo(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="folder" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.moveTo")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘⇧P</Text>
      </MenuItem>

      <MenuItem
        testID={`ctx-move-up-${props.node.id}`}
        disabled={!props.canMoveUp}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onMoveUp(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="chevron-left" size={13} class="tint-ink-secondary shrink-0 rotate-90" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.moveUp")}</Text>
        </View>
      </MenuItem>

      <MenuItem
        testID={`ctx-move-down-${props.node.id}`}
        disabled={!props.canMoveDown}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onMoveDown(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="chevron-down" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">{t("workspace.ctx.moveDown")}</Text>
        </View>
      </MenuItem>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Destructive Move to Trash */}
      <MenuItem
        testID={`ctx-delete-${props.node.id}`}
        destructive={true}
        class="group w-full flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus:bg-tint-field data-destructive:hover:bg-destructive/10 data-destructive:focus:bg-destructive/10"
        onSelect={() => props.onDelete(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="x" size={13} class="tint-destructive shrink-0" />
          <Text class="text-sm text-destructive truncate">{t("workspace.ctx.moveToTrash")}</Text>
        </View>
      </MenuItem>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Footer metadata */}
      <View class="px-2.5 py-1 gap-0.5" testID={`ctx-meta-${props.node.id}`}>
        <Text class="text-xs text-ink-tertiary">{labelForWorkspaceKind(props.node.node_kind)}</Text>
        <If when={Boolean(editedTime())}>
          <Text class="text-xs text-ink-tertiary">
            {t("workspace.ctx.lastEdited", { time: editedTime() })}
          </Text>
        </If>
      </View>
    </ContextMenu>
  );
}
