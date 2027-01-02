/**
 * TableColumnHeaderMenu (W22) — Right-click `<ContextMenu closeOnPressOutside={false}>`
 * & Chevron `<Popover>` column header actions + Hidden Columns toolbar popover.
 *
 * Actions supported on every column header:
 * - Insert column left / right
 * - Rename / Change field type
 * - Sort ascending / descending / clear
 * - Freeze / Unfreeze column
 * - Hide column
 * - Delete column with inline two-step confirmation (zero native alert/confirm)
 *
 * Strictly obeys Popover single-source-of-truth (`onOpenChange` only, ZERO trigger `onPress` toggle)
 * and Tone UI zero-Emoji monochrome `<ToneIcon>` discipline.
 */
import { type JSX, signal, Text, View } from "nsh";
import {
  Button,
  ContextMenu,
  type DataTableSortDirection,
  MenuItem,
  MenuSeparator,
  Popover,
} from "nsh/base";
import type { TableField } from "../../lib/types";
import { MOTION, ToneIcon, ToneTooltip } from "../../ui";
import {
  type ExtendedFieldMeta,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
} from "./TableFieldWidgets";
import { tablesGridCopy } from "./tableGridHelpers";

export interface TableColumnHeaderCellProps {
  field: TableField;
  fieldMeta?: ExtendedFieldMeta | null;
  sortDirection?: DataTableSortDirection | null;
  isFrozen?: boolean;
  canHide: boolean;
  onSort: (key: string, direction: DataTableSortDirection | null) => void;
  onInsertColumn?: (field: TableField, side: "left" | "right") => void;
  onToggleFreeze?: (key: string) => void;
  onHideColumn: (key: string) => void;
  onEditField: (field: TableField) => void;
  onBatchAiFill?: (field: TableField) => void;
  onRequestDeleteField: (field: TableField) => void;
  /** Optional direct inline-confirmed delete handler (bypasses secondary dialog). */
  onConfirmedDeleteField?: (field: TableField) => void;
}

const MENU_ITEM_CLASS =
  "w-full flex-row items-center gap-2 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40";

const CTX_ITEM_CLASS =
  "w-full flex-row items-center gap-2 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus:bg-tint-field";

export function TableColumnHeaderCell(props: TableColumnHeaderCellProps): JSX.Element {
  const menuOpen = signal<boolean>(false);
  const ctxOpen = signal<boolean>(false);
  const confirmDelete = signal<boolean>(false);

  const copy = () => tablesGridCopy();
  const fieldKind = () => resolveExtendedFieldKind(props.field, props.fieldMeta);
  const fieldIcon = () => resolveExtendedFieldIcon(fieldKind());

  const runAndClose = (fn: () => void) => {
    confirmDelete.set(false);
    menuOpen.set(false);
    ctxOpen.set(false);
    fn();
  };

  const handleDeleteClick = () => {
    if (props.onConfirmedDeleteField) {
      if (!confirmDelete()) {
        confirmDelete.set(true);
        return;
      }
      runAndClose(() => props.onConfirmedDeleteField?.(props.field));
      return;
    }
    runAndClose(() => props.onRequestDeleteField(props.field));
  };

  return (
    <ContextMenu
      open={ctxOpen()}
      closeOnPressOutside={false}
      offset={4}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupClass="w-[224px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
      onOpenChange={({ open }) => {
        ctxOpen.set(open);
        if (!open) confirmDelete.set(false);
      }}
      onCancel={() => {
        ctxOpen.set(false);
        confirmDelete.set(false);
      }}
      trigger={
        <View
          class="flex-1 flex-row items-center justify-between gap-1.5 min-w-0 h-full px-1"
          testID={`tables-col-header-${props.field.key}`}
        >
          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
            <ToneIcon
              name={fieldIcon()}
              size={12}
              class="tint-ink-tertiary shrink-0"
            />
            <Text
              class={`text-sm truncate ${
                props.sortDirection
                  ? "font-semibold text-foreground"
                  : "font-medium text-ink-secondary"
              }`}
            >
              {props.field.name}
            </Text>
            <If when={Boolean(props.isFrozen)}>
              <ToneIcon
                name="lock"
                size={10}
                class="tint-ink-tertiary shrink-0"
              />
            </If>
            <If when={props.sortDirection === "ascending"}>
              <ToneIcon name="arrow-up" size={11} class="tint-foreground shrink-0" />
            </If>
            <If when={props.sortDirection === "descending"}>
              <ToneIcon name="arrow-down" size={11} class="tint-foreground shrink-0" />
            </If>
          </View>

          <Popover
            open={menuOpen()}
            placement="bottom"
            align="end"
            offset={4}
            closeOnEscape={true}
            closeOnPressOutside={true}
            popupStyle={MOTION.popover}
            popupStartingClass="opacity-0 scale-[0.97] -translate-y-0.5"
            popupEndingClass="opacity-0 scale-[0.97] -translate-y-0.5"
            popupClass="w-[224px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
            onOpenChange={({ open }) => {
              menuOpen.set(open);
              if (!open) confirmDelete.set(false);
            }}
            onCancel={() => {
              menuOpen.set(false);
              confirmDelete.set(false);
            }}
            trigger={
              <Button
                testID={`tables-col-menu-trigger-${props.field.key}`}
                accessibilityLabel={`${props.field.name} ${copy().colMenuA11y}`}
                style={MOTION.press}
                class={`h-5 w-5 rounded-[5px] items-center justify-center shrink-0 hover:bg-tint-field active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                  menuOpen() ? "bg-tint-strong" : ""
                }`}
              >
                <ToneIcon
                  name="chevron-down"
                  size={11}
                  class={menuOpen() ? "tint-foreground" : "tint-ink-tertiary"}
                />
              </Button>
            }
          >
            <View class="gap-0.5" testID={`tables-col-menu-${props.field.key}`}>
              <If when={Boolean(props.onInsertColumn)}>
                <Button
                  testID={`tables-col-insert-left-${props.field.key}`}
                  class={MENU_ITEM_CLASS}
                  onPress={() => runAndClose(() => props.onInsertColumn?.(props.field, "left"))}
                >
                  <ToneIcon name="chevron-left" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground flex-1">{copy().insertLeft}</Text>
                </Button>
                <Button
                  testID={`tables-col-insert-right-${props.field.key}`}
                  class={MENU_ITEM_CLASS}
                  onPress={() => runAndClose(() => props.onInsertColumn?.(props.field, "right"))}
                >
                  <ToneIcon name="chevron-right" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground flex-1">{copy().insertRight}</Text>
                </Button>
                <View class="h-[1px] bg-border my-1" />
              </If>

              <Button
                testID={`tables-col-sort-asc-${props.field.key}`}
                class={MENU_ITEM_CLASS}
                onPress={() => runAndClose(() => props.onSort(props.field.key, "ascending"))}
              >
                <ToneIcon name="arrow-up" size={14} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground flex-1">{copy().sortAsc}</Text>
                <If when={props.sortDirection === "ascending"}>
                  <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                </If>
              </Button>

              <Button
                testID={`tables-col-sort-desc-${props.field.key}`}
                class={MENU_ITEM_CLASS}
                onPress={() => runAndClose(() => props.onSort(props.field.key, "descending"))}
              >
                <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground flex-1">{copy().sortDesc}</Text>
                <If when={props.sortDirection === "descending"}>
                  <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                </If>
              </Button>

              <If when={Boolean(props.sortDirection)}>
                <Button
                  testID={`tables-col-sort-clear-${props.field.key}`}
                  class={MENU_ITEM_CLASS}
                  onPress={() => runAndClose(() => props.onSort(props.field.key, null))}
                >
                  <ToneIcon name="rotate-ccw" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-ink-secondary flex-1">{copy().clearSort}</Text>
                </Button>
              </If>

              <View class="h-[1px] bg-border my-1" />

              <Button
                testID={`tables-col-edit-${props.field.key}`}
                class={MENU_ITEM_CLASS}
                onPress={() => runAndClose(() => props.onEditField(props.field))}
              >
                <ToneIcon name="pencil" size={14} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground flex-1">{copy().editField}</Text>
              </Button>

              <If when={fieldKind() === "ai_field" && Boolean(props.onBatchAiFill)}>
                <Button
                  testID={`tables-col-batch-aifill-${props.field.key}`}
                  class={MENU_ITEM_CLASS}
                  onPress={() => runAndClose(() => props.onBatchAiFill?.(props.field))}
                >
                  <ToneIcon name="sparkles" size={14} class="tint-cobalt shrink-0" />
                  <Text class="text-base text-cobalt font-medium flex-1">批量 AI 填充</Text>
                </Button>
              </If>

              <If when={Boolean(props.onToggleFreeze)}>
                <Button
                  testID={`tables-col-freeze-${props.field.key}`}
                  class={MENU_ITEM_CLASS}
                  onPress={() => runAndClose(() => props.onToggleFreeze?.(props.field.key))}
                >
                  <ToneIcon name="lock" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground flex-1">
                    {props.isFrozen ? copy().unfreezeColumn : copy().freezeColumn}
                  </Text>
                  <If when={Boolean(props.isFrozen)}>
                    <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                  </If>
                </Button>
              </If>

              <Button
                testID={`tables-col-hide-${props.field.key}`}
                disabled={!props.canHide}
                class={MENU_ITEM_CLASS}
                onPress={() => runAndClose(() => props.onHideColumn(props.field.key))}
              >
                <ToneIcon name="eye-off" size={14} class="tint-ink-secondary shrink-0" />
                <Text class="text-base text-foreground flex-1">{copy().hideColumn}</Text>
              </Button>

              <If when={Boolean(props.field.id)}>
                <View class="h-[1px] bg-border my-1" />
                <If
                  when={confirmDelete()}
                  else={
                    <Button
                      testID={`tables-col-delete-${props.field.key}`}
                      class="w-full flex-row items-center gap-2 rounded-[7px] px-2.5 py-1.5 hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={handleDeleteClick}
                    >
                      <ToneIcon name="trash-2" size={14} class="tint-destructive shrink-0" />
                      <Text class="text-base text-destructive flex-1">{copy().deleteColumn}</Text>
                    </Button>
                  }
                >
                  <View
                    class="flex-row items-center gap-1 px-1 py-0.5"
                    testID={`tables-col-delete-confirm-inline-${props.field.key}`}
                  >
                    <Button
                      testID={`tables-col-delete-confirm-yes-${props.field.key}`}
                      class="flex-1 flex-row items-center justify-center gap-1 rounded-[6px] bg-destructive/15 px-2 py-1.5 hover:bg-destructive/25"
                      onPress={handleDeleteClick}
                    >
                      <ToneIcon name="trash-2" size={12} class="tint-destructive shrink-0" />
                      <Text class="text-sm font-semibold text-destructive">
                        {copy().confirmDeleteInline}
                      </Text>
                    </Button>
                    <Button
                      testID={`tables-col-delete-confirm-cancel-${props.field.key}`}
                      class="px-2 py-1.5 rounded-[6px] hover:bg-tint-field"
                      onPress={() => confirmDelete.set(false)}
                    >
                      <Text class="text-sm text-ink-secondary">{copy().cancelDeleteInline}</Text>
                    </Button>
                  </View>
                </If>
              </If>
            </View>
          </Popover>
        </View>
      }
    >
      {/* Native Right-Click ContextMenu Items */}
      <If when={Boolean(props.onInsertColumn)}>
        <MenuItem
          testID={`tables-col-ctx-insert-left-${props.field.key}`}
          class={CTX_ITEM_CLASS}
          onSelect={() => runAndClose(() => props.onInsertColumn?.(props.field, "left"))}
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="chevron-left" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">{copy().insertLeft}</Text>
          </View>
        </MenuItem>
        <MenuItem
          testID={`tables-col-ctx-insert-right-${props.field.key}`}
          class={CTX_ITEM_CLASS}
          onSelect={() => runAndClose(() => props.onInsertColumn?.(props.field, "right"))}
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="chevron-right" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">{copy().insertRight}</Text>
          </View>
        </MenuItem>
        <MenuSeparator class="h-[1px] bg-border my-1" />
      </If>

      <MenuItem
        testID={`tables-col-ctx-sort-asc-${props.field.key}`}
        class={CTX_ITEM_CLASS}
        onSelect={() => runAndClose(() => props.onSort(props.field.key, "ascending"))}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="arrow-up" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{copy().sortAsc}</Text>
        </View>
      </MenuItem>

      <MenuItem
        testID={`tables-col-ctx-sort-desc-${props.field.key}`}
        class={CTX_ITEM_CLASS}
        onSelect={() => runAndClose(() => props.onSort(props.field.key, "descending"))}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{copy().sortDesc}</Text>
        </View>
      </MenuItem>

      <MenuSeparator class="h-[1px] bg-border my-1" />

      <MenuItem
        testID={`tables-col-ctx-edit-${props.field.key}`}
        class={CTX_ITEM_CLASS}
        onSelect={() => runAndClose(() => props.onEditField(props.field))}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="pencil" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{copy().editField}</Text>
        </View>
      </MenuItem>

      <If when={fieldKind() === "ai_field" && Boolean(props.onBatchAiFill)}>
        <MenuItem
          testID={`tables-col-ctx-batch-aifill-${props.field.key}`}
          class={CTX_ITEM_CLASS}
          onSelect={() => runAndClose(() => props.onBatchAiFill?.(props.field))}
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="sparkles" size={14} class="tint-cobalt shrink-0" />
            <Text class="text-base text-cobalt font-medium truncate">批量 AI 填充</Text>
          </View>
        </MenuItem>
      </If>

      <If when={Boolean(props.onToggleFreeze)}>
        <MenuItem
          testID={`tables-col-ctx-freeze-${props.field.key}`}
          class={CTX_ITEM_CLASS}
          onSelect={() => runAndClose(() => props.onToggleFreeze?.(props.field.key))}
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="lock" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground truncate">
              {props.isFrozen ? copy().unfreezeColumn : copy().freezeColumn}
            </Text>
          </View>
        </MenuItem>
      </If>

      <MenuItem
        testID={`tables-col-ctx-hide-${props.field.key}`}
        disabled={!props.canHide}
        class={CTX_ITEM_CLASS}
        onSelect={() => runAndClose(() => props.onHideColumn(props.field.key))}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="eye-off" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground truncate">{copy().hideColumn}</Text>
        </View>
      </MenuItem>

      <If when={Boolean(props.field.id)}>
        <MenuSeparator class="h-[1px] bg-border my-1" />
        <MenuItem
          testID={`tables-col-ctx-delete-${props.field.key}`}
          class="w-full flex-row items-center gap-2 rounded-[7px] px-2.5 py-1.5 hover:bg-destructive/10 focus:bg-destructive/10"
          onSelect={() => runAndClose(() => props.onRequestDeleteField(props.field))}
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="trash-2" size={14} class="tint-destructive shrink-0" />
            <Text class="text-base text-destructive truncate">{copy().deleteColumn}</Text>
          </View>
        </MenuItem>
      </If>
    </ContextMenu>
  );
}

export interface HiddenColumnsPopoverProps {
  fields: readonly TableField[];
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>;
  hiddenKeys: readonly string[];
  onToggleColumn: (key: string) => void;
  onRestoreAll: () => void;
}

export function HiddenColumnsPopover(props: HiddenColumnsPopoverProps): JSX.Element {
  const open = signal<boolean>(false);
  const hiddenCount = () => props.hiddenKeys.length;
  const isHidden = (key: string) => props.hiddenKeys.includes(key);

  return (
    <Popover
      open={open()}
      placement="bottom"
      align="end"
      offset={6}
      closeOnEscape={true}
      closeOnPressOutside={true}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-0.5"
      popupClass="w-[240px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
      onOpenChange={({ open: next }) => open.set(next)}
      onCancel={() => open.set(false)}
      trigger={
        <Button
          testID="tables-columns-visibility-btn"
          accessibilityLabel={
            hiddenCount() > 0
              ? tablesGridCopy().hiddenColumnsCount(hiddenCount())
              : tablesGridCopy().columnsButton
          }
          tooltip={
            <ToneTooltip
              label={
                hiddenCount() > 0
                  ? tablesGridCopy().hiddenColumnsCount(hiddenCount())
                  : tablesGridCopy().columnsButton
              }
            />
          }
          style={MOTION.press}
          class={`h-7 px-2 rounded-[6px] flex-row items-center gap-1 active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
            open() || hiddenCount() > 0 ? "bg-tint-strong" : "hover:bg-tint-field"
          }`}
        >
          <ToneIcon
            name={hiddenCount() > 0 ? "eye-off" : "columns"}
            size={13}
            class={hiddenCount() > 0 ? "tint-foreground" : "tint-ink-secondary"}
          />
          <If when={hiddenCount() > 0}>
            <Text
              class="text-xs font-medium text-foreground tabular-nums"
              testID="tables-hidden-columns-badge"
            >
              {`${hiddenCount()}`}
            </Text>
          </If>
        </Button>
      }
    >
      <View class="gap-1.5" testID="tables-columns-visibility-popover">
        <View class="flex-row items-center justify-between px-1.5 pt-0.5">
          <Text class="text-sm font-medium text-ink-secondary">
            {tablesGridCopy().columnsButton}
          </Text>
          <If when={hiddenCount() > 0}>
            <Button
              testID="tables-restore-all-columns-btn"
              style={MOTION.press}
              class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field active:scale-[0.96]"
              onPress={() => {
                props.onRestoreAll();
                open.set(false);
              }}
            >
              <Text class="text-sm font-medium text-foreground">
                {tablesGridCopy().showAllColumns}
              </Text>
            </Button>
          </If>
        </View>

        <View class="gap-0.5">
          <Each of={[...props.fields]} key={(f) => f.key}>
            {(field) => {
              const hidden = () => isHidden(field().key);
              const visibleCount = () => props.fields.length - props.hiddenKeys.length;
              const disableHide = () => !hidden() && visibleCount() <= 1;
              return (
                <Button
                  testID={`tables-toggle-col-${field().key}`}
                  disabled={disableHide()}
                  class="w-full flex-row items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 hover:bg-tint-field disabled:opacity-40"
                  onPress={() => props.onToggleColumn(field().key)}
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <ToneIcon
                      name={resolveExtendedFieldIcon(
                        resolveExtendedFieldKind(field(), props.fieldMetaByKey?.[field().key]),
                      )}
                      size={12}
                      class="tint-ink-tertiary shrink-0"
                    />
                    <Text
                      class={`text-base truncate ${
                        hidden() ? "text-ink-tertiary" : "text-foreground"
                      }`}
                    >
                      {field().name}
                    </Text>
                  </View>
                  <ToneIcon
                    name={hidden() ? "eye-off" : "eye"}
                    size={13}
                    class={hidden() ? "tint-ink-tertiary" : "tint-ink-secondary"}
                  />
                </Button>
              );
            }}
          </Each>
        </View>
      </View>
    </Popover>
  );
}
