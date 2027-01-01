/**
 * WorkspaceTrashDrawer — Clean Tone UI sheet listing soft-deleted (`archived_at`) workspace nodes (W12).
 *
 * Features CJK IME-safe search filter, monochrome node type icons, archived timestamp,
 * one-click Restore (`rotate-ccw`), and inline-confirmed Permanent Delete (`trash-2`) with zero native alerts.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { WorkspaceNodeKind } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  type ToneIconName,
  ToneInput,
  ToneSheet,
} from "../../ui";
import { parseToneIconName } from "./chrome/IconPickerPopover";
import { defaultIconForWorkspaceNodeKind } from "./WorkspaceContextMenu";
import { formatShortDateTime } from "./workspaceData";

export interface TrashNodeItem {
  id: string;
  space_id?: string;
  parent_id?: string | null;
  provider_plugin?: string;
  node_kind: WorkspaceNodeKind;
  target_uri?: string;
  title_cache: string;
  icon?: string | null;
  archived_at?: string | null;
  updated_at?: string;
}

export interface WorkspaceTrashDrawerProps {
  open: boolean;
  items: TrashNodeItem[];
  loading?: boolean;
  busyNodeId?: string | null;
  error?: string | null;
  onClose: () => void;
  onRefresh?: () => void;
  onRestore: (item: TrashNodeItem) => void | Promise<void>;
  onPermanentDelete: (item: TrashNodeItem) => void | Promise<void>;
}

function resolveTrashItemIcon(item: TrashNodeItem): ToneIconName {
  return parseToneIconName(item.icon) ?? defaultIconForWorkspaceNodeKind(item.node_kind);
}

function labelForTrashKind(kind: WorkspaceNodeKind): string {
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

export function WorkspaceTrashDrawer(props: WorkspaceTrashDrawerProps): JSX.Element {
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const confirmDeleteId = signal<string | null>(null);

  const isEn = () => resolvedLocale() === "en";

  effect(() => {
    const open = props.open;
    if (!open) {
      void Promise.resolve().then(() => {
        searchRaw.set("");
        searchCommitted.set("");
        confirmDeleteId.set(null);
      });
    }
  });

  // Clear stale inline confirmation if the target node leaves the trash list
  effect(() => {
    const pendingId = confirmDeleteId();
    if (pendingId && !props.items.some((item) => item.id === pendingId)) {
      void Promise.resolve().then(() => confirmDeleteId.set(null));
    }
  });

  const filteredItems = computed<TrashNodeItem[]>(() => {
    const q = searchCommitted().trim().toLowerCase();
    if (!q) return props.items;
    return props.items.filter((item) => {
      const title = (item.title_cache || "").toLowerCase();
      const kind = labelForTrashKind(item.node_kind).toLowerCase();
      return title.includes(q) || kind.includes(q);
    });
  });

  const sheetTitle = () => (isEn() ? "Trash" : "回收站");

  const sheetSubtitle = () => {
    const count = props.items.length;
    if (count === 0) {
      return isEn()
        ? "Archived items can be restored anytime"
        : "已移入回收站的内容可随时还原";
    }
    return isEn() ? `${count} archived items` : `${count} 项已移入回收站`;
  };

  return (
    <ToneSheet
      open={props.open}
      side="right"
      widthClass="w-[420px]"
      title={sheetTitle()}
      subtitle={sheetSubtitle()}
      onClose={props.onClose}
      headerActions={
        <If when={Boolean(props.onRefresh)}>
          <ToneButton
            variant="ghost"
            size="icon"
            testID="workspace-trash-refresh"
            accessibilityLabel={isEn() ? "Refresh trash" : "刷新回收站"}
            busy={Boolean(props.loading)}
            onPress={() => props.onRefresh?.()}
          >
            <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
          </ToneButton>
        </If>
      }
      footer={
        <ToneButton
          variant="secondary"
          size="sm"
          testID="workspace-trash-close"
          label={t("common.close")}
          onPress={props.onClose}
        />
      }
    >
      <View class="flex-col gap-3" testID="workspace-trash-drawer">
        {/* IME-safe search bar */}
        <ToneInput
          value={searchRaw()}
          placeholder={isEn() ? "Filter archived pages, tables, or files…" : "搜索回收站中的文档、表格或文件…"}
          testID="workspace-trash-search"
          prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
          onChange={(v) => searchRaw.set(v)}
          onCommittedChange={(v) => searchCommitted.set(v)}
        />

        {/* Inline error feedback */}
        <If when={Boolean(props.error)}>
          <View
            style={G2}
            class="flex-row items-center gap-2 rounded-[8px] bg-destructive/10 px-3 py-2"
            testID="workspace-trash-error"
          >
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-xs text-destructive flex-1">{props.error}</Text>
          </View>
        </If>

        {/* Loading skeleton */}
        <If when={Boolean(props.loading) && props.items.length === 0}>
          <View class="gap-2" testID="workspace-trash-loading">
            <View style={G2} class="h-12 rounded-[8px] bg-tint-group" />
            <View style={G2} class="h-12 rounded-[8px] bg-tint-group" />
            <View style={G2} class="h-12 rounded-[8px] bg-tint-group" />
          </View>
        </If>

        {/* Empty trash state */}
        <If when={!props.loading && props.items.length === 0}>
          <ToneEmpty
            title={isEn() ? "Trash is empty" : "回收站为空"}
            description={
              isEn()
                ? "Deleted pages, tables, and files stay here so you can restore or remove them permanently."
                : "删除的文档、多维表与文件会暂存于此，可随时一键还原或彻底清理。"
            }
          />
        </If>

        {/* Empty search results state */}
        <If when={props.items.length > 0 && filteredItems().length === 0}>
          <ToneEmpty
            title={isEn() ? "No matching items" : "未找到匹配项目"}
            description={
              isEn()
                ? "Try a different keyword to find archived items."
                : "请更换关键词或清除筛选条件。"
            }
            actionLabel={isEn() ? "Clear search" : "清除搜索"}
            onAction={() => {
              searchRaw.set("");
              searchCommitted.set("");
            }}
          />
        </If>

        {/* Archived node list */}
        <If when={filteredItems().length > 0}>
          <View class="flex-col gap-1" testID="workspace-trash-list">
            <Each of={filteredItems()} key={(item) => item.id}>
              {(item) => {
                const isBusy = () => props.busyNodeId === item().id;
                const isConfirming = () => confirmDeleteId() === item().id;
                const archivedTime = () =>
                  formatShortDateTime(item().archived_at ?? item().updated_at);
                const title = () => item().title_cache?.trim() || t("pages.untitled");

                return (
                  <View
                    style={G2}
                    testID={`workspace-trash-item-${item().id}`}
                    class="flex-col rounded-[8px] px-2.5 py-2 hover:bg-tint-field gap-2"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                        <ToneIcon
                          name={resolveTrashItemIcon(item())}
                          size={15}
                          class="tint-ink-secondary shrink-0"
                        />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-sm font-medium text-foreground truncate">
                            {title()}
                          </Text>
                          <View class="flex-row items-center gap-1.5">
                            <Text class="text-xs text-ink-tertiary">
                              {labelForTrashKind(item().node_kind)}
                            </Text>
                            <If when={Boolean(archivedTime())}>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {isEn()
                                  ? `Archived ${archivedTime()}`
                                  : `移入于 ${archivedTime()}`}
                              </Text>
                            </If>
                          </View>
                        </View>
                      </View>

                      <If when={!isConfirming()}>
                        <View class="flex-row items-center gap-1 shrink-0">
                          <Button
                            testID={`workspace-trash-restore-${item().id}`}
                            disabled={isBusy()}
                            busy={isBusy()}
                            accessibilityLabel={isEn() ? `Restore ${title()}` : `还原 ${title()}`}
                            style={MOTION.press}
                            class="h-7 px-2 rounded-[6px] flex-row items-center gap-1 hover:bg-tint-strong active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                            onPress={() => void props.onRestore(item())}
                          >
                            <ToneIcon name="rotate-ccw" size={13} class="tint-ink-secondary" />
                            <Text class="text-xs font-medium text-foreground">
                              {isEn() ? "Restore" : "还原"}
                            </Text>
                          </Button>

                          <Button
                            testID={`workspace-trash-delete-${item().id}`}
                            disabled={isBusy()}
                            accessibilityLabel={
                              isEn() ? `Delete ${title()} permanently` : `永久删除 ${title()}`
                            }
                            style={MOTION.press}
                            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-destructive/10 active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                            onPress={() => confirmDeleteId.set(item().id)}
                          >
                            <ToneIcon name="trash-2" size={13} class="tint-destructive" />
                          </Button>
                        </View>
                      </If>
                    </View>

                    {/* Inline irreversible delete confirmation (zero native alert/confirm) */}
                    <If when={isConfirming()}>
                      <View
                        testID={`workspace-trash-confirm-bar-${item().id}`}
                        class="flex-row items-center justify-between gap-2 pt-1.5 border-t border-border"
                      >
                        <Text class="text-xs text-destructive flex-1">
                          {isEn()
                            ? "Permanently delete? This cannot be undone."
                            : "永久删除后无法恢复，确认继续？"}
                        </Text>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            testID={`workspace-trash-cancel-delete-${item().id}`}
                            label={t("common.cancel")}
                            disabled={isBusy()}
                            onPress={() => confirmDeleteId.set(null)}
                          />
                          <ToneButton
                            variant="danger"
                            size="sm"
                            testID={`workspace-trash-confirm-delete-${item().id}`}
                            label={isEn() ? "Delete forever" : "永久删除"}
                            busy={isBusy()}
                            onPress={() => {
                              confirmDeleteId.set(null);
                              void props.onPermanentDelete(item());
                            }}
                          />
                        </View>
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
