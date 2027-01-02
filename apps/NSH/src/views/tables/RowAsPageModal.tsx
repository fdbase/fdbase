/**
 * RowAsPageModal (W23) — Row-as-Page 3-Mode Viewer (Side Peek / Center Modal / Full Page).
 */
import { cleanup, computed, effect, type JSX, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input, RichEditor, type RichEditorSession } from "nsh/base";
import { t } from "../../lib/i18n";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneInput, ToneSheet, ToneTooltip } from "../../ui";
import {
  getRecordTitle,
  type RelationLinkItem,
} from "../workspace/workspaceData";
import { isFeishuRichCellKind } from "./TableFeishuCellBadges";
import type { ComputedCellCacheEntry } from "./tableFormulaEngine";
import {
  type ExtendedFieldMeta,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  type SpaceMemberOption,
  TableFieldWidgetEditor,
} from "./TableFieldWidgets";
import {
  movePropertyOrder,
  orderFieldsByPropertyOrder,
  parseInlineCellInput,
  rawCellToEditableText,
  type RowPageOpenMode,
  tablesGridCopy,
} from "./tableGridHelpers";

export interface RowAsPageModalProps {
  open: boolean;
  mode: RowPageOpenMode;
  spaceId: string;
  table: TableSchema | null;
  record: TableRecord | null;
  draftCells: TableRecord["cells"];
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>;
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  computedCellMap?: ReadonlyMap<string, ComputedCellCacheEntry>;
  propertyOrder?: readonly string[];
  saving: boolean;
  liveSyncing: boolean;
  editorSession: RichEditorSession;
  onModeChange: (mode: RowPageOpenMode) => void;
  onPropertyOrderChange?: (nextOrder: string[]) => void;
  onEnsureRelatedRecords?: (tableId: string) => void;
  onEnsureFieldOption?: (field: TableField, optionLabel: string) => Promise<boolean>;
  onClose: () => void;
  onCellChange: (fieldKey: string, value: TableCellValue) => void;
  onSave: () => void;
  onDelete: () => void;
  onCopyMarkdown: () => void;
  onOpenRelation: (link: RelationLinkItem) => void;
  onTriggerButton?: (record: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell?: (record: TableRecord, field: TableField) => Promise<void> | void;
  onComposingChange: (composing: boolean) => void;
}

function RowPropertyFieldInput(props: {
  spaceId: string;
  field: TableField;
  record: TableRecord;
  value: TableCellValue | undefined;
  meta?: ExtendedFieldMeta | null;
  allFields: readonly TableField[];
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  computedCellMap?: ReadonlyMap<string, ComputedCellCacheEntry>;
  onEnsureRelatedRecords?: (tableId: string) => void;
  onEnsureFieldOption?: (field: TableField, optionLabel: string) => Promise<boolean>;
  onValueChange: (key: string, value: TableCellValue) => void;
  onOpenRelation: (link: RelationLinkItem) => void;
  onTriggerButton?: (record: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell?: (record: TableRecord, field: TableField) => Promise<void> | void;
}): JSX.Element {
  const kind = computed(() => resolveExtendedFieldKind(props.field, props.meta));
  const textValue = signal<string>(rawCellToEditableText(props.value));

  effect(() => {
    const incomingText = rawCellToEditableText(props.value);
    void Promise.resolve().then(() => {
      if (incomingText !== textValue()) {
        textValue.set(incomingText);
      }
    });
  });

  const usesWidgetEditor = () => {
    const k = kind();
    return (
      k === "multi_select" || k === "date_range" || k === "member" ||
      k === "relation" || k === "rollup" || k === "formula" || k === "boolean" ||
      isFeishuRichCellKind(k) ||
      (k === "select" && (props.field.options?.length ?? 0) > 0)
    );
  };

  return (
    <If
      when={usesWidgetEditor()}
      else={
        <ToneInput
          value={textValue()}
          placeholder={t("tables.inputFieldPlaceholder", { name: props.field.name })}
          accessibilityLabel={props.field.name}
          onChange={(v) => {
            textValue.set(v);
            props.onValueChange(props.field.key, parseInlineCellInput(props.field, v));
          }}
        />
      }
    >
      <TableFieldWidgetEditor
        spaceId={props.spaceId}
        field={props.field}
        record={props.record}
        value={props.value}
        meta={props.meta}
        allFields={props.allFields}
        siblingTables={props.siblingTables}
        relatedRecordsByTable={props.relatedRecordsByTable}
        spaceMembers={props.spaceMembers}
        computedCellMap={props.computedCellMap}
        onEnsureRelatedRecords={props.onEnsureRelatedRecords}
        onEnsureFieldOption={props.onEnsureFieldOption}
        onValueChange={props.onValueChange}
        onOpenRelation={props.onOpenRelation}
        onTriggerButton={props.onTriggerButton}
        onAiFillCell={props.onAiFillCell}
      />
    </If>
  );
}

function RowModeSwitcher(props: {
  mode: RowPageOpenMode;
  onModeChange: (mode: RowPageOpenMode) => void;
}): JSX.Element {
  const copy = () => tablesGridCopy();
  const btnClass = (active: boolean) =>
    `h-7 w-7 rounded-[6px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
      active ? "bg-tint-strong" : "hover:bg-tint-field"
    }`;

  return (
    <View class="flex-row items-center gap-0.5" testID="tables-row-mode-switcher">
      <Button
        testID="tables-row-mode-peek"
        selected={props.mode === "peek"}
        accessibilityLabel={copy().modePeek}
        tooltip={<ToneTooltip label={copy().modePeek} />}
        style={MOTION.press}
        class={btnClass(props.mode === "peek")}
        onPress={() => props.onModeChange("peek")}
      >
        <ToneIcon
          name="panel-right"
          size={14}
          class={props.mode === "peek" ? "tint-foreground" : "tint-ink-secondary"}
        />
      </Button>

      <Button
        testID="tables-row-mode-center"
        selected={props.mode === "center"}
        accessibilityLabel={copy().modeCenter}
        tooltip={<ToneTooltip label={copy().modeCenter} />}
        style={MOTION.press}
        class={btnClass(props.mode === "center")}
        onPress={() => props.onModeChange("center")}
      >
        <ToneIcon
          name="columns-2"
          size={14}
          class={props.mode === "center" ? "tint-foreground" : "tint-ink-secondary"}
        />
      </Button>

      <Button
        testID="tables-row-mode-full"
        selected={props.mode === "full"}
        accessibilityLabel={copy().modeFull}
        tooltip={<ToneTooltip label={copy().modeFull} />}
        style={MOTION.press}
        class={btnClass(props.mode === "full")}
        onPress={() => props.onModeChange("full")}
      >
        <ToneIcon
          name="maximize-2"
          size={14}
          class={props.mode === "full" ? "tint-foreground" : "tint-ink-secondary"}
        />
      </Button>
    </View>
  );
}

export function RowAsPageModal(props: RowAsPageModalProps): JSX.Element {
  const propertiesExpanded = signal<boolean>(true);
  const titleDraft = signal<string>("");
  const localPropertyOrder = signal<string[]>([]);

  // Guarantee Escape dismisses Row-as-Page cleanly across all 3 modes (peek / center / full)
  let unbindEscape: (() => void) | null = null;
  const releaseEscapeBinding = () => {
    if (!unbindEscape) return;
    try { unbindEscape(); } catch { /* ignore teardown */ }
    unbindEscape = null;
  };
  cleanup(releaseEscapeBinding);

  effect(() => {
    const isOpen = props.open;
    releaseEscapeBinding();
    if (!isOpen) return;
    try {
      unbindEscape = keymap.bind(
        {
          escape: () => {
            if (props.open) {
              props.onClose();
            }
          },
        },
        { scope: "app", when: "always" },
      );
    } catch {
      // graceful fallback in minimal headless test environments
    }
  });

  const primaryField = computed<TableField | null>(() => {
    const fields = props.table?.fields ?? [];
    return fields.find((f) => f.type === "text") ?? fields[0] ?? null;
  });

  const effectivePropertyOrder = computed<readonly string[]>(() =>
    props.propertyOrder && props.propertyOrder.length > 0
      ? props.propertyOrder
      : localPropertyOrder(),
  );

  const orderedFields = computed<TableField[]>(() =>
    orderFieldsByPropertyOrder(props.table?.fields ?? [], effectivePropertyOrder()),
  );

  const hasCustomOrder = computed<boolean>(() => effectivePropertyOrder().length > 0);

  const displayTitle = computed<string>(() => {
    const tbl = props.table;
    const rec = props.record;
    if (!tbl || !rec) return t("tables.recordDetail");
    const pf = primaryField();
    if (pf) {
      const liveVal = props.draftCells[pf.key];
      if (typeof liveVal === "string" && liveVal.trim()) return liveVal.trim();
      if (typeof liveVal === "number" && Number.isFinite(liveVal)) return String(liveVal);
    }
    return getRecordTitle(rec, tbl.fields);
  });

  effect(() => {
    const pf = primaryField();
    const rec = props.record;
    const next = pf && rec ? rawCellToEditableText(props.draftCells[pf.key]) : "";
    void Promise.resolve().then(() => {
      if (next !== titleDraft()) {
        titleDraft.set(next);
      }
    });
  });

  const handleTitleChange = (next: string) => {
    titleDraft.set(next);
    const pf = primaryField();
    if (!pf) return;
    props.onCellChange(pf.key, parseInlineCellInput(pf, next));
  };

  const handleMoveProperty = (fieldKey: string, delta: -1 | 1) => {
    const fields = props.table?.fields ?? [];
    const next = movePropertyOrder(fields, effectivePropertyOrder(), fieldKey, delta);
    localPropertyOrder.set(next);
    props.onPropertyOrderChange?.(next);
  };

  const handleResetPropertyOrder = () => {
    localPropertyOrder.set([]);
    props.onPropertyOrderChange?.([]);
  };

  const renderContent = (isFull: boolean): JSX.Element => {
    const fields = () => orderedFields();
    const copy = () => tablesGridCopy();

    return (
      <View class={`gap-4 ${isFull ? "w-full max-w-[760px] mx-auto" : "w-full"}`}>
        {/* Live-synced Editable Row Title */}
        <If when={Boolean(primaryField())}>
          <View class="gap-1">
            <Input
              testID="tables-row-title-input"
              value={titleDraft()}
              placeholder={copy().untitledRecord}
              accessibilityLabel={primaryField()?.name ?? copy().untitledRecord}
              autoCorrect={false}
              spellCheck={false}
              class={`${
                isFull ? "text-3xl font-medium" : "text-xl font-medium"
              } text-foreground placeholder:text-ink-tertiary py-1`}
              onCompositionChange={({ composing }) => props.onComposingChange(composing)}
              onChange={({ value }) => handleTitleChange(value)}
            />
          </View>
        </If>

        {/* Collapsible & Reorderable Properties Section */}
        <View class="gap-2 rounded-[10px] border border-border/70 bg-surface/60 p-3">
          <View class="flex-row items-center justify-between gap-2">
            <Button
              testID="tables-row-props-toggle"
              accessibilityLabel={
                propertiesExpanded() ? copy().hideProperties : copy().showProperties
              }
              style={MOTION.hover}
              class="flex-1 flex-row items-center gap-1.5 py-0.5 rounded-[6px] hover:bg-tint-field px-1"
              onPress={() => propertiesExpanded.update((v) => !v)}
            >
              <ToneIcon
                name={propertiesExpanded() ? "chevron-down" : "chevron-right"}
                size={13}
                class="tint-ink-secondary"
              />
              <Text class="text-sm text-ink-secondary">
                {copy().propertiesSection}
              </Text>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {`${fields().length}`}
              </Text>
            </Button>

            <View class="flex-row items-center gap-2 shrink-0">
              <If when={propertiesExpanded() && hasCustomOrder()}>
                <Button
                  testID="tables-row-props-reset-order"
                  style={MOTION.press}
                  class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field active:scale-[0.96]"
                  onPress={handleResetPropertyOrder}
                >
                  <Text class="text-sm text-ink-secondary">{copy().resetPropertyOrder}</Text>
                </Button>
              </If>
              <Text class="text-xs text-ink-tertiary">
                {props.liveSyncing ? copy().saving : copy().liveSynced}
              </Text>
            </View>
          </View>

          <If when={propertiesExpanded() && Boolean(props.record)}>
            <View class="gap-2.5 pt-1" testID="tables-row-sheet-body">
              <Each of={fields()} key={(f) => `${props.record?.id ?? ""}:${f.key}`}>
                {(field, idx) => (
                  <View class="gap-1" testID={`tables-row-prop-${field().key}`}>
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                        <ToneIcon
                          name={resolveExtendedFieldIcon(
                            resolveExtendedFieldKind(field(), props.fieldMetaByKey?.[field().key]),
                          )}
                          size={12}
                          class="tint-ink-tertiary shrink-0"
                        />
                        <Text class="text-sm text-ink-secondary truncate">
                          {field().name}
                        </Text>
                      </View>
                      <If when={fields().length > 1}>
                        <View class="flex-row items-center gap-0.5 shrink-0">
                          <Button
                            testID={`tables-row-prop-up-${field().key}`}
                            disabled={idx() === 0}
                            accessibilityLabel={copy().movePropertyUp}
                            class="h-5 w-5 rounded-[4px] items-center justify-center hover:bg-tint-field disabled:opacity-30"
                            onPress={() => handleMoveProperty(field().key, -1)}
                          >
                            <ToneIcon name="arrow-up" size={11} class="tint-ink-tertiary" />
                          </Button>
                          <Button
                            testID={`tables-row-prop-down-${field().key}`}
                            disabled={idx() === fields().length - 1}
                            accessibilityLabel={copy().movePropertyDown}
                            class="h-5 w-5 rounded-[4px] items-center justify-center hover:bg-tint-field disabled:opacity-30"
                            onPress={() => handleMoveProperty(field().key, 1)}
                          >
                            <ToneIcon name="arrow-down" size={11} class="tint-ink-tertiary" />
                          </Button>
                        </View>
                      </If>
                    </View>

                    <RowPropertyFieldInput
                      spaceId={props.spaceId}
                      field={field()}
                      record={{ ...props.record!, cells: props.draftCells }}
                      value={props.draftCells[field().key]}
                      meta={props.fieldMetaByKey?.[field().key]}
                      allFields={props.table?.fields ?? []}
                      siblingTables={props.siblingTables}
                      relatedRecordsByTable={props.relatedRecordsByTable}
                      spaceMembers={props.spaceMembers}
                      computedCellMap={props.computedCellMap}
                      onEnsureRelatedRecords={props.onEnsureRelatedRecords}
                      onEnsureFieldOption={props.onEnsureFieldOption}
                      onValueChange={(key, val) => props.onCellChange(key, val)}
                      onOpenRelation={(link) => {
                        props.onClose();
                        props.onOpenRelation(link);
                      }}
                      onTriggerButton={props.onTriggerButton}
                      onAiFillCell={props.onAiFillCell}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>

        {/* Rich Markdown Document Body */}
        <View class="gap-2 pt-2 border-t border-border">
          <Text class="text-sm text-ink-tertiary">{t("tables.body")}</Text>
          <View
            style={G2}
            class={`rounded-[12px] bg-surface p-3 ${isFull ? "min-h-[320px]" : "min-h-[180px]"}`}
          >
            <RichEditor
              class={isFull ? "min-h-[300px]" : "min-h-[160px]"}
              editor={props.editorSession}
              editable={true}
              placeholder={t("tables.bodyPlaceholder")}
              accessibilityLabel={t("tables.bodyEditorA11y")}
              testID="tables-row-rich-editor"
              classes={{
                root: "text-foreground",
                content: "text-foreground",
                caret: "bg-foreground",
                placeholder: "text-ink-tertiary",
                selection: "bg-tint-strong",
                nodes: {
                  // repo-lint-disable-next-line no-nsh-font-semibold -- document prose
                  "heading[level=1]": "text-xl font-semibold text-foreground",
                  // repo-lint-disable-next-line no-nsh-font-semibold -- document prose
                  "heading[level=2]": "text-lg font-semibold text-foreground",
                  paragraph: "text-base text-foreground",
                  codeBlock: "bg-code-bg rounded-md p-2.5 font-mono text-sm text-foreground",
                },
                marks: {
                  // repo-lint-disable-next-line no-nsh-font-semibold -- document prose
                  bold: "font-semibold text-foreground",
                  code: "bg-code-bg px-1 rounded-sm font-mono text-sm text-foreground",
                  link: "text-cobalt underline",
                },
              }}
              onCompositionChange={({ composing }) => props.onComposingChange(composing)}
            />
          </View>
        </View>
      </View>
    );
  };

  const renderFooter = (): JSX.Element => (
    <View class="flex-row items-center justify-between w-full">
      <ToneButton
        label={t("common.delete")}
        variant="ghost"
        size="sm"
        testID="tables-row-delete-btn"
        onPress={props.onDelete}
      />
      <View class="flex-row items-center gap-2">
        <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onClose} />
        <ToneButton
          label={t("common.save")}
          variant="primary"
          busy={props.saving}
          testID="tables-row-save-btn"
          onPress={props.onSave}
        />
      </View>
    </View>
  );

  return (
    <>
      {/* Mode 1: Side Peek (Right Drawer Sheet) */}
      <If when={props.open && props.mode === "peek"}>
        <ToneSheet
          open={true}
          title={displayTitle()}
          subtitle={props.table?.name ?? ""}
          widthClass="w-[540px]"
          onClose={props.onClose}
          headerActions={
            <View class="flex-row items-center gap-1">
              <RowModeSwitcher mode={props.mode} onModeChange={props.onModeChange} />
              <ToneButton
                label="Markdown"
                variant="ghost"
                size="sm"
                testID="tables-row-copy-md"
                onPress={props.onCopyMarkdown}
              />
            </View>
          }
          footer={renderFooter()}
        >
          {renderContent(false)}
        </ToneSheet>
      </If>

      {/* Mode 2: Center Modal (Centered Dialog Card — animation="none" prevents fade-out overlay from swallowing clicks during mode switches) */}
      <If when={props.open && props.mode === "center"}>
        <Dialog
          open={true}
          role="dialog"
          animation="none"
          accessibilityLabel={displayTitle()}
          testID="tables-row-center-modal"
          backdropTestID="tables-row-center-backdrop"
          backdropClass="bg-scrim"
          class="items-center justify-center p-6 pointer-events-box-none"
          onOpenChange={({ open }) => { if (!open) props.onClose(); }}
          onCancel={props.onClose}
        >
          <View
            style={G2}
            class="rounded-[16px] bg-sheet border border-outline shadow-tone-l w-[720px] max-w-full h-[82%] max-h-[820px] flex-col overflow-hidden"
          >
            {/* Modal Top Bar */}
            <View class="h-[46px] shrink-0 flex-row items-center justify-between px-4 border-b border-border gap-2">
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="table-2" size={14} class="tint-ink-tertiary shrink-0" />
                <Text class="text-sm text-ink-secondary truncate">
                  {props.table?.name ?? ""}
                </Text>
                <Text class="text-sm text-ink-tertiary">/</Text>
                <Text class="text-base text-foreground truncate">{displayTitle()}</Text>
              </View>
              <View class="flex-row items-center gap-1 shrink-0">
                <RowModeSwitcher mode={props.mode} onModeChange={props.onModeChange} />
                <ToneButton
                  label="Markdown"
                  variant="ghost"
                  size="sm"
                  testID="tables-row-copy-md"
                  onPress={props.onCopyMarkdown}
                />
                <ToneButton
                  variant="ghost"
                  size="icon"
                  accessibilityLabel={t("common.close")}
                  onPress={props.onClose}
                >
                  <ToneIcon name="x" size={15} class="tint-ink-secondary" />
                </ToneButton>
              </View>
            </View>

            <Scroll class="flex-1" contentClass="p-5">
              {renderContent(false)}
            </Scroll>

            <View class="px-4 py-3 border-t border-border">
              {renderFooter()}
            </View>
          </View>
        </Dialog>
      </If>

      {/* Mode 3: Full Page (Full-Canvas Document View with Breadcrumb Back to Table) */}
      <If when={props.open && props.mode === "full"}>
        <View
          class="absolute inset-0 z-30 flex-col bg-background overflow-hidden"
          testID="tables-row-full-page"
        >
          {/* 46px Full-Page Breadcrumb Bar */}
          <View class="h-[46px] shrink-0 flex-row items-center justify-between px-4 border-b border-outline/40 bg-background gap-3">
            <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
              <Button
                testID="tables-row-full-back"
                accessibilityLabel={tablesGridCopy().backToTable}
                style={MOTION.press}
                class="flex-row items-center gap-1.5 px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring"
                onPress={props.onClose}
              >
                <ToneIcon name="chevron-left" size={14} class="tint-ink-secondary" />
                <ToneIcon name="table-2" size={13} class="tint-ink-tertiary" />
                <Text class="text-base text-ink-secondary truncate max-w-[200px]">
                  {props.table?.name ?? tablesGridCopy().backToTable}
                </Text>
              </Button>
              <Text class="text-sm text-ink-tertiary select-none">/</Text>
              <Text class="text-base text-foreground truncate max-w-[280px]">{displayTitle()}</Text>
            </View>

            <View class="flex-row items-center gap-1.5 shrink-0">
              <RowModeSwitcher mode={props.mode} onModeChange={props.onModeChange} />
              <ToneButton
                label="Markdown"
                variant="ghost"
                size="sm"
                testID="tables-row-copy-md"
                onPress={props.onCopyMarkdown}
              />
              <ToneButton
                label={t("common.delete")}
                variant="ghost"
                size="sm"
                testID="tables-row-delete-btn"
                onPress={props.onDelete}
              />
              <ToneButton
                label={t("common.save")}
                variant="primary"
                size="sm"
                busy={props.saving}
                testID="tables-row-save-btn"
                onPress={props.onSave}
              />
            </View>
          </View>

          <Scroll class="flex-1" contentClass="px-10 py-8">
            {renderContent(true)}
          </Scroll>
        </View>
      </If>
    </>
  );
}
