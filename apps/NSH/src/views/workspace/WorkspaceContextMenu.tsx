/**
 * WorkspaceContextMenu — Native NSH `<ContextMenu closeOnPressOutside={false}>` and shared
 * `<WorkspaceNodeMenuContent>` for workspace tree rows.
 *
 * - Right-click uses `<WorkspaceContextMenu>` (`<ContextMenu>` + `<MenuItem>` / `<MenuSeparator>`).
 * - Hover `...` button anchors `<WorkspaceNodeMenuContent>` inside a `<Popover placement="bottom" align="end">`.
 * - Both share the exact same action props, crisp monochrome Lucide `<ToneIcon>`, keyboard hints,
 *   optional W28 AI pipeline entry, and footer metadata — zero Emoji anywhere.
 */
import { type JSX, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { tWorkspaceMemory } from "../../lib/i18n/locales/workspaceMemory";
import type { WorkspaceNode } from "../../lib/types";
import { openWorkspaceNodeInSidePane } from "../../shell/sidepane";
import {
  formatChildExtensionLabel,
  resolveWorkspaceCreateIcon,
  type WorkspaceCreateNodeOption,
} from "../../lib/workspaceCreateApi";
import { MOTION, ToneIcon } from "../../ui";
import { formatShortDateTime, isVirtualMemoryNode } from "./workspaceData";
import {
  aiPipelineLabel,
  labelForWorkspaceKind,
  ReadOnlyMemoryMetaFooter,
} from "./WorkspaceMenuPrimitives";

export {
  defaultIconForWorkspaceNode,
  defaultIconForWorkspaceNodeKind,
  WorkspaceNodeIcon,
  type WorkspaceNodeIconProps,
} from "./WorkspaceMenuPrimitives";

export interface WorkspaceNodeMenuActionsProps {
  node: WorkspaceNode;
  kbEnabled: boolean;
  tablesEnabled: boolean;
  supportsChildren?: boolean;
  extensionCreateOptions?: readonly WorkspaceCreateNodeOption[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  onTogglePin: (node: WorkspaceNode) => void;
  onCreateSubpage: (node: WorkspaceNode) => void;
  onCreateSubtable: (node: WorkspaceNode) => void;
  onUploadSubfile: (node: WorkspaceNode) => void;
  onCreateExtensionChild?: (node: WorkspaceNode, option: WorkspaceCreateNodeOption) => void;
  onCopyLink: (node: WorkspaceNode) => void;
  onDuplicate: (node: WorkspaceNode) => void;
  onRename: (node: WorkspaceNode) => void;
  onMoveTo: (node: WorkspaceNode) => void;
  onMoveUp: (node: WorkspaceNode) => void;
  onMoveDown: (node: WorkspaceNode) => void;
  onDelete: (node: WorkspaceNode) => void;
  onRunAiPipeline?: (node: WorkspaceNode) => void;
  onOpenInMemory?: (node: WorkspaceNode) => void;
}

export interface WorkspaceNodeMenuContentProps extends WorkspaceNodeMenuActionsProps {
  onClose?: () => void;
  testIDPrefix?: string;
}

export interface WorkspaceContextMenuProps extends WorkspaceNodeMenuActionsProps {
  open: boolean;
  trigger: JSX.Element;
  onOpenChange: (open: boolean) => void;
}

const MENU_ITEM_CLASS =
  "w-full min-h-8 flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus:bg-tint-field disabled:opacity-40";

const DESTRUCTIVE_MENU_ITEM_CLASS =
  "group w-full min-h-8 flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-destructive/10 focus:bg-destructive/10";

const POPOVER_ROW_CLASS =
  "w-full min-h-8 flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field active:bg-tint-strong focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40";

const POPOVER_DESTRUCTIVE_ROW_CLASS =
  "w-full min-h-8 flex-row items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 hover:bg-destructive/10 active:bg-destructive/15 focus-visible:outline-2 focus-visible:outline-ring";

/**
 * Pure menu content built with `<Button>` rows for anchoring inside a tree row's `...` `<Popover>`.
 * Shares the exact same action contract and icon semantics as right-click `<WorkspaceContextMenu>`.
 */
export function WorkspaceNodeMenuContent(props: WorkspaceNodeMenuContentProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const editedTime = () => formatShortDateTime(props.node.updated_at);
  const isReadOnlyMemory = () => isVirtualMemoryNode(props.node);
  const canCreateChildren = () =>
    !isReadOnlyMemory() && props.node.node_kind !== "file" && props.supportsChildren !== false;
  const extOptions = () => props.extensionCreateOptions ?? [];
  const tid = (suffix: string) => `${props.testIDPrefix ?? "ctx"}-${suffix}-${props.node.id}`;

  const invoke = (handler: (node: WorkspaceNode) => void) => {
    props.onClose?.();
    handler(props.node);
  };

  return (
    <View class="w-full flex-col gap-0.5" testID={tid("menu-content")}>
      <If
        when={!isReadOnlyMemory()}
        else={
          <>
            <Button testID={tid("copy-link")} style={MOTION.hover} class={POPOVER_ROW_CLASS} onPress={() => invoke(props.onCopyLink)}>
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="link" size={13} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground truncate">{t("workspace.ctx.copyLink")}</Text>
              </View>
            </Button>
            <If when={Boolean(props.onOpenInMemory)}>
              <Button testID={tid("open-memory")} style={MOTION.hover} class={POPOVER_ROW_CLASS} onPress={() => { if (props.onOpenInMemory) invoke(props.onOpenInMemory); }}>
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <ToneIcon name="brain" size={13} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">{tWorkspaceMemory("workspace.ctx.openInMemory")}</Text>
                </View>
              </Button>
            </If>
            <View class="h-[1px] bg-border my-1" />
            <ReadOnlyMemoryMetaFooter testID={tid("meta")} editedTime={editedTime()} />
          </>
        }
      >
      {/* Open in Global Side Pane */}
      <Button
        testID={tid("open-sidepane")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke((node) => openWorkspaceNodeInSidePane(node))}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="panel-right" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("sidepane.openInSidePane")}</Text>
        </View>
      </Button>

      {/* Favorites toggle */}
      <Button
        testID={tid("toggle-pin")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onTogglePin)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon
            name={props.node.is_pinned ? "star-filled" : "star"}
            size={13}
            class="tint-ink-secondary shrink-0"
          />
          <Text class="text-base text-foreground truncate">
            {props.node.is_pinned
              ? t("workspace.ctx.removeFavorite")
              : t("workspace.ctx.addFavorite")}
          </Text>
        </View>
      </Button>

      {/* Create child nodes */}
      <If when={canCreateChildren() && (props.kbEnabled || props.tablesEnabled || extOptions().length > 0)}>
        <View class="h-[1px] bg-border my-1" />
        <If when={props.kbEnabled}>
          <Button
            testID={tid("new-subpage")}
            style={MOTION.hover}
            class={POPOVER_ROW_CLASS}
            onPress={() => invoke(props.onCreateSubpage)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="plus" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">{t("workspace.newSubpage")}</Text>
            </View>
          </Button>
        </If>
        <If when={props.tablesEnabled}>
          <Button
            testID={tid("new-subtable")}
            style={MOTION.hover}
            class={POPOVER_ROW_CLASS}
            onPress={() => invoke(props.onCreateSubtable)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="table-2" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">{t("workspace.newSubtable")}</Text>
            </View>
          </Button>
        </If>
        <If when={props.kbEnabled}>
          <Button
            testID={tid("upload-subfile")}
            style={MOTION.hover}
            class={POPOVER_ROW_CLASS}
            onPress={() => invoke(props.onUploadSubfile)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="upload" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">{t("workspace.uploadSubfile")}</Text>
            </View>
          </Button>
        </If>
        <Each of={extOptions()} key={(opt) => `${opt.provider_plugin}:${opt.node_kind}`}>
          {(opt) => (
            <Button testID={tid(`new-subext-${opt().provider_plugin}`)} style={MOTION.hover} class={POPOVER_ROW_CLASS} onPress={() => { const chosen = opt(); props.onClose?.(); props.onCreateExtensionChild?.(props.node, chosen); }}>
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name={resolveWorkspaceCreateIcon(opt().icon, "blocks")} size={13} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground truncate">{formatChildExtensionLabel(opt(), isEn())}</Text>
              </View>
            </Button>
          )}
        </Each>
      </If>

      <View class="h-[1px] bg-border my-1" />

      {/* Copy link / Duplicate / Rename / Move / Reorder */}
      <Button
        testID={tid("copy-link")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onCopyLink)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="link" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.copyLink")}</Text>
        </View>
      </Button>

      <Button
        testID={tid("duplicate")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onDuplicate)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="copy" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.duplicate")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘D</Text>
      </Button>

      <Button
        testID={tid("rename")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onRename)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="pencil" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.rename")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘⇧R</Text>
      </Button>

      <Button
        testID={tid("move")}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onMoveTo)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="folder-input" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveTo")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘⇧P</Text>
      </Button>

      <Button
        testID={tid("move-up")}
        disabled={!props.canMoveUp}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onMoveUp)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="arrow-up" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveUp")}</Text>
        </View>
      </Button>

      <Button
        testID={tid("move-down")}
        disabled={!props.canMoveDown}
        style={MOTION.hover}
        class={POPOVER_ROW_CLASS}
        onPress={() => invoke(props.onMoveDown)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="arrow-down" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveDown")}</Text>
        </View>
      </Button>

      {/* Optional W28 AI knowledge pipeline action */}
      <If when={Boolean(props.onRunAiPipeline)}>
        <View class="h-[1px] bg-border my-1" />
        <Button
          testID={tid("ai-pipeline")}
          style={MOTION.hover}
          class={POPOVER_ROW_CLASS}
          onPress={() => {
            if (props.onRunAiPipeline) invoke(props.onRunAiPipeline);
          }}
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="wand-2" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">{aiPipelineLabel()}</Text>
          </View>
        </Button>
      </If>

      <View class="h-[1px] bg-border my-1" />

      {/* Destructive Move to Trash */}
      <Button
        testID={tid("delete")}
        style={MOTION.hover}
        class={POPOVER_DESTRUCTIVE_ROW_CLASS}
        onPress={() => invoke(props.onDelete)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="trash-2" size={13} class="tint-destructive shrink-0" />
          <Text class="text-base text-destructive truncate">{t("workspace.ctx.moveToTrash")}</Text>
        </View>
      </Button>

      <View class="h-[1px] bg-border my-1" />

      {/* Footer metadata */}
      <View class="px-2.5 py-1 gap-0.5" testID={tid("meta")}>
        <Text class="text-xs text-ink-tertiary">{labelForWorkspaceKind(props.node.node_kind)}</Text>
        <If when={Boolean(editedTime())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {t("workspace.ctx.lastEdited", { time: editedTime() })}
          </Text>
        </If>
      </View>
      </If>
    </View>
  );
}

/**
 * Right-click `<ContextMenu closeOnPressOutside={false}>` for workspace tree and favorite rows.
 */
export function WorkspaceContextMenu(props: WorkspaceContextMenuProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const editedTime = () => formatShortDateTime(props.node.updated_at);
  const isReadOnlyMemory = () => isVirtualMemoryNode(props.node);
  const canCreateChildren = () =>
    !isReadOnlyMemory() && props.node.node_kind !== "file" && props.supportsChildren !== false;
  const extOptions = () => props.extensionCreateOptions ?? [];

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
      <If
        when={!isReadOnlyMemory()}
        else={
          <>
            <MenuItem testID={`ctx-copy-link-${props.node.id}`} class={MENU_ITEM_CLASS} onSelect={() => props.onCopyLink(props.node)}>
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="link" size={13} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground truncate">{t("workspace.ctx.copyLink")}</Text>
              </View>
            </MenuItem>
            <If when={Boolean(props.onOpenInMemory)}>
              <MenuItem testID={`ctx-open-memory-${props.node.id}`} class={MENU_ITEM_CLASS} onSelect={() => props.onOpenInMemory?.(props.node)}>
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <ToneIcon name="brain" size={13} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">{tWorkspaceMemory("workspace.ctx.openInMemory")}</Text>
                </View>
              </MenuItem>
            </If>
            <MenuSeparator class="h-[1px] bg-border my-1" />
            <ReadOnlyMemoryMetaFooter testID={`ctx-meta-${props.node.id}`} editedTime={editedTime()} />
          </>
        }
      >
      {/* Open in Global Side Pane */}
      <MenuItem
        testID={`ctx-open-sidepane-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => openWorkspaceNodeInSidePane(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="panel-right" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("sidepane.openInSidePane")}</Text>
        </View>
      </MenuItem>

      {/* Favorites toggle */}
      <MenuItem
        testID={`ctx-toggle-pin-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onTogglePin(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon
            name={props.node.is_pinned ? "star-filled" : "star"}
            size={13}
            class="tint-ink-secondary shrink-0"
          />
          <Text class="text-base text-foreground truncate">
            {props.node.is_pinned
              ? t("workspace.ctx.removeFavorite")
              : t("workspace.ctx.addFavorite")}
          </Text>
        </View>
      </MenuItem>

      {/* Create child nodes */}
      <If when={canCreateChildren() && (props.kbEnabled || props.tablesEnabled || extOptions().length > 0)}>
        <MenuSeparator class="h-[1px] bg-border my-1" />
        <If when={props.kbEnabled}>
          <MenuItem
            testID={`ctx-new-subpage-${props.node.id}`}
            class={MENU_ITEM_CLASS}
            onSelect={() => props.onCreateSubpage(props.node)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon name="plus" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">{t("workspace.newSubpage")}</Text>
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
              <Text class="text-base text-foreground truncate">{t("workspace.newSubtable")}</Text>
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
              <ToneIcon name="upload" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground truncate">{t("workspace.uploadSubfile")}</Text>
            </View>
          </MenuItem>
        </If>
        <Each of={extOptions()} key={(opt) => `${opt.provider_plugin}:${opt.node_kind}`}>
          {(opt) => (
            <MenuItem testID={`ctx-new-subext-${opt().provider_plugin}-${props.node.id}`} class={MENU_ITEM_CLASS} onSelect={() => props.onCreateExtensionChild?.(props.node, opt())}>
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name={resolveWorkspaceCreateIcon(opt().icon, "blocks")} size={13} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground truncate">{formatChildExtensionLabel(opt(), isEn())}</Text>
              </View>
            </MenuItem>
          )}
        </Each>
      </If>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Copy link / Duplicate / Rename / Move / Reorder */}
      <MenuItem
        testID={`ctx-copy-link-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onCopyLink(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="link" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.copyLink")}</Text>
        </View>
      </MenuItem>

      <MenuItem
        testID={`ctx-duplicate-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onDuplicate(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="copy" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.duplicate")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘D</Text>
      </MenuItem>

      <MenuItem
        testID={`ctx-rename-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onRename(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="pencil" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.rename")}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary shrink-0">⌘⇧R</Text>
      </MenuItem>

      <MenuItem
        testID={`ctx-move-${props.node.id}`}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onMoveTo(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="folder-input" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveTo")}</Text>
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
          <ToneIcon name="arrow-up" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveUp")}</Text>
        </View>
      </MenuItem>

      <MenuItem
        testID={`ctx-move-down-${props.node.id}`}
        disabled={!props.canMoveDown}
        class={MENU_ITEM_CLASS}
        onSelect={() => props.onMoveDown(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="arrow-down" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{t("workspace.ctx.moveDown")}</Text>
        </View>
      </MenuItem>

      {/* Optional W28 AI knowledge pipeline action */}
      <If when={Boolean(props.onRunAiPipeline)}>
        <MenuSeparator class="h-[1px] bg-border my-1" />
        <MenuItem
          testID={`ctx-ai-pipeline-${props.node.id}`}
          class={MENU_ITEM_CLASS}
          onSelect={() => props.onRunAiPipeline?.(props.node)}
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="wand-2" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">{aiPipelineLabel()}</Text>
          </View>
        </MenuItem>
      </If>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Destructive Move to Trash */}
      <MenuItem
        testID={`ctx-delete-${props.node.id}`}
        destructive={true}
        class={DESTRUCTIVE_MENU_ITEM_CLASS}
        onSelect={() => props.onDelete(props.node)}
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="trash-2" size={13} class="tint-destructive shrink-0" />
          <Text class="text-base text-destructive truncate">{t("workspace.ctx.moveToTrash")}</Text>
        </View>
      </MenuItem>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      {/* Footer metadata */}
      <View class="px-2.5 py-1 gap-0.5" testID={`ctx-meta-${props.node.id}`}>
        <Text class="text-xs text-ink-tertiary">{labelForWorkspaceKind(props.node.node_kind)}</Text>
        <If when={Boolean(editedTime())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {t("workspace.ctx.lastEdited", { time: editedTime() })}
          </Text>
        </If>
      </View>
      </If>
    </ContextMenu>
  );
}
