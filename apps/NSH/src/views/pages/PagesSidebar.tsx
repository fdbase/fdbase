/**
 * Left 272px "Codync Roster" sidebar (tree + search + folder context pill) extracted from
 * `PageEditorCanvas`. Hidden by the parent when embedded in the unified WorkspaceView.
 * State and navigation live in the parent; this component renders and forwards intents.
 */
import { type JSX, Text, View } from "nsh";
import { Button, Tree, type TreeEntry, type TreeItem } from "nsh/base";
import { t } from "../../lib/i18n";
import { G2, MOTION, ToneButton, ToneIcon, ToneInput, ToneTooltip } from "../../ui";

export interface PagesSidebarProps {
  searchOpen: boolean;
  searchValue: string;
  /** Title of the active folder context pill, or `null` when no folder is selected. */
  selectedFolderTitle: string | null;
  creatingPage: boolean;
  loading: boolean;
  hasNodes: boolean;
  treeItems: TreeItem[];
  expandedIds: string[];
  selectedId: string | null;
  onToggleSearch: () => void;
  onSearchChange: (value: string) => void;
  onSearchCommit: (value: string) => void;
  onNewFolder: () => void;
  onNewPage: () => void;
  onRenameFolder: () => void;
  onDeleteFolder: () => void;
  onExpandedChange: (expanded: string[]) => void;
  onSelectedChange: (selected: string) => void;
  onAction: (id: string) => void;
}

export function PagesSidebar(props: PagesSidebarProps): JSX.Element {
  const renderTreeRow = (entry: TreeEntry): JSX.Element => (
    <View
      style={{ paddingLeft: 10 + entry.depth * 14 }}
      class="flex-row items-center gap-2 py-1.5 pr-2.5"
      testID={`pages-tree-item-${entry.id}`}
    >
      <View
        style={
          entry.folder
            ? {
                ...MOTION.chevron,
                transform: [{ rotate: props.expandedIds.includes(entry.id) ? "90deg" : "0deg" }],
              }
            : undefined
        }
        class="items-center justify-center"
      >
        <ToneIcon
          name={entry.folder ? "chevron-right" : "file-text"}
          size={14}
          class="tint-ink-secondary"
        />
      </View>
      <Text class="text-base flex-1 truncate text-foreground">{entry.label}</Text>
    </View>
  );

  return (
    <View class="w-[272px] bg-sidebar border-r border-border flex-col" testID="pages-sidebar">
      <View class="h-[46px] px-4 border-b border-outline/40 flex-row items-center justify-between gap-2">
        <Text class="text-lg font-semibold text-foreground">{t("pages.title")}</Text>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="pages-search-toggle"
            accessibilityLabel={t("pages.search")}
            tooltip={<ToneTooltip label={t("pages.search")} />}
            style={MOTION.press}
            class={`h-8 w-8 rounded-full border border-border items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${props.searchOpen ? "bg-tint-strong" : "hover:bg-tint-field"}`}
            onPress={() => props.onToggleSearch()}
          >
            <ToneIcon name="search" size={14} />
          </Button>
          <Button
            testID="pages-new-folder-btn"
            accessibilityLabel={t("pages.newFolder")}
            tooltip={<ToneTooltip label={t("pages.newFolder")} />}
            style={MOTION.press}
            class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onNewFolder()}
          >
            <ToneIcon name="folder" size={14} />
          </Button>
          <Button
            testID="pages-new-page-btn"
            accessibilityLabel={t("pages.newDoc")}
            tooltip={<ToneTooltip label={t("pages.newDoc")} shortcut="⌘N" />}
            disabled={props.creatingPage}
            style={MOTION.press}
            class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onNewPage()}
          >
            <ToneIcon name="plus" size={14} />
          </Button>
        </View>
      </View>

      <If when={props.searchOpen}>
        <View class="px-3 pb-2">
          <ToneInput
            value={props.searchValue}
            placeholder={t("pages.filterPlaceholder")}
            autoFocus={true}
            testID="pages-tree-search"
            onChange={(v) => props.onSearchChange(v)}
            onCommittedChange={(v) => props.onSearchCommit(v)}
          />
        </View>
      </If>

      {/* Active folder context pill (only when a folder is selected, allows rename/delete) */}
      <If when={props.selectedFolderTitle !== null}>
        <View class="px-3 pb-1.5 flex-row items-center justify-between gap-1">
          <Text class="text-xs text-ink-tertiary truncate flex-1">
            {props.selectedFolderTitle ?? ""}
          </Text>
          <ToneButton
            label={t("common.rename")}
            variant="ghost"
            size="sm"
            testID="pages-rename-folder-btn"
            onPress={() => props.onRenameFolder()}
          />
          <ToneButton
            label={t("common.delete")}
            variant="ghost"
            size="sm"
            testID="pages-delete-folder-btn"
            onPress={() => props.onDeleteFolder()}
          />
        </View>
      </If>

      <View class="flex-1 overflow-hidden">
        <If
          when={!props.loading || props.hasNodes}
          else={
            <View class="px-3 py-2 gap-1.5">
              <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
              <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
              <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
            </View>
          }
        >
          <Tree
            class="flex-1"
            listClass="px-2 pb-3 gap-0.5"
            itemClass="group rounded-[8px] bg-transparent hover:bg-tint-field selected:bg-tint-strong"
            itemStyle={G2}
            items={props.treeItems}
            expanded={props.expandedIds}
            selected={props.selectedId}
            reveal={true}
            accessibilityLabel={t("pages.treeA11y")}
            testID="pages-tree"
            renderItem={renderTreeRow}
            onExpandedChange={({ expanded }) => props.onExpandedChange(expanded)}
            onSelectedChange={({ selected }) => props.onSelectedChange(selected)}
            onAction={({ id }) => props.onAction(id)}
            empty={
              <View class="px-4 py-6">
                <Text class="text-sm text-ink-tertiary">{t("pages.emptyTree")}</Text>
              </View>
            }
          />
        </If>
      </View>
    </View>
  );
}
