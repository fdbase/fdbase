/**
 * TableFieldModal.tsx — Field Manager / Add / Edit Dialog with:
 * - Option add/rename/delete & Tone UI canonical color palette picker (`select`/`multi_select`)
 * - Relation target table picker, Date Range reminder toggle, Member multi toggle, Rollup config
 * - Formula expression editor with clickable `{field}` chips & live real error message preview
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input, type SelectItem } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableRecord, TableSchema } from "../../lib/types";
import { G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  type CanonicalOptionColor,
  deterministicOptionTone,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  extendedFieldTypeLabel,
  extendedFieldTypeSelectItems,
  getTagToneSpec,
  isRelationLikeFieldKind,
  resolveExtendedFieldKind,
  type RollupAggregateOp,
  type SelectOptionItem,
  TAG_PALETTE,
} from "./tableContract";
import {
  type FeishuFieldDraftState,
  TableFieldExtraConfig,
} from "./TableFieldExtraConfig";
import { evaluateFormulaExpression } from "./tableFormulaEngine";

export interface TableFieldModalProps {
  open: boolean;
  activeTable: TableSchema | null;
  siblingTables: readonly TableSchema[];
  records: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  editingFieldId: string | null;
  newFieldName: string;
  newFieldType: ExtendedFieldKind;
  newFieldOptionItems: readonly SelectOptionItem[];
  newFieldRelationTarget: string;
  newFieldReminderEnabled: boolean;
  newFieldAllowMultipleMembers: boolean;
  newFieldRollupRelationKey: string;
  newFieldRollupTargetKey: string;
  newFieldRollupOp: RollupAggregateOp;
  newFieldFormulaExpr: string;
  feishuDraft: FeishuFieldDraftState;
  fieldError: string | null;
  savingField: boolean;
  onClose: () => void;
  onEditExistingField: (field: TableField) => void;
  onDeleteExistingField: (field: TableField) => void;
  onFieldNameChange: (v: string) => void;
  onFieldTypeChange: (v: ExtendedFieldKind) => void;
  onFieldOptionItemsChange: (items: SelectOptionItem[]) => void;
  onFieldRelationTargetChange: (v: string) => void;
  onFieldReminderToggle: () => void;
  onFieldAllowMultiMembersToggle: () => void;
  onFieldRollupRelationKeyChange: (v: string) => void;
  onFieldRollupTargetKeyChange: (v: string) => void;
  onFieldRollupOpChange: (v: RollupAggregateOp) => void;
  onFieldFormulaExprChange: (v: string) => void;
  onPatchFeishuDraft: (patch: Partial<FeishuFieldDraftState>) => void;
  onConfirmSaveField: () => void;
}

export function TableFieldModal(props: TableFieldModalProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const newOptionLabel = signal<string>("");
  const optionComposing = signal<boolean>(false);

  const fieldTypeItems = (): SelectItem[] => extendedFieldTypeSelectItems();

  const formulaPreview = computed(() => {
    const expr = props.newFieldFormulaExpr.trim();
    if (!expr || !props.activeTable) return null;
    const sampleRec: TableRecord =
      props.records[0] ?? {
        id: "preview",
        table_id: props.activeTable.id,
        cells: {},
        updated_at: "",
      };
    return evaluateFormulaExpression(expr, sampleRec, props.activeTable.fields);
  });

  const handleAddOptionItem = () => {
    if (optionComposing()) return;
    const label = newOptionLabel().trim();
    if (!label) return;
    if (props.newFieldOptionItems.some((o) => o.label === label)) {
      newOptionLabel.set("");
      return;
    }
    const defaultColor = deterministicOptionTone(label).canonicalColor;
    props.onFieldOptionItemsChange([...props.newFieldOptionItems, { label, color: defaultColor }]);
    newOptionLabel.set("");
  };

  const handleRenameOptionItem = (idx: number, nextLabel: string) => {
    props.onFieldOptionItemsChange(
      props.newFieldOptionItems.map((it, i) => (i === idx ? { ...it, label: nextLabel } : it)),
    );
  };

  const handleCycleOptionColor = (idx: number, color: CanonicalOptionColor) => {
    props.onFieldOptionItemsChange(
      props.newFieldOptionItems.map((it, i) => (i === idx ? { ...it, color } : it)),
    );
  };

  const handleRemoveOptionItem = (idx: number) => {
    props.onFieldOptionItemsChange(props.newFieldOptionItems.filter((_, i) => i !== idx));
  };

  return (
    <ToneDialog
      open={props.open}
      title={props.editingFieldId ? t("tables.editField") : t("tables.manageFields")}
      testID="tables-fields-dialog"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton label={t("common.close")} variant="ghost" onPress={props.onClose} />
          <ToneButton
            label={props.editingFieldId ? t("tables.saveField") : t("tables.addField")}
            variant="primary"
            busy={props.savingField}
            testID="tables-confirm-add-field"
            onPress={props.onConfirmSaveField}
          />
        </View>
      }
    >
      <If when={(props.activeTable?.fields.length ?? 0) > 0}>
        <Scroll class="max-h-[160px]" contentClass="gap-1">
          <Each of={props.activeTable?.fields ?? []} key={(f) => f.key}>
            {(field) => {
              const resolvedKind = () =>
                resolveExtendedFieldKind(field(), props.fieldMetaByKey[field().key]);
              return (
                <View style={G2} class="flex-row items-center justify-between px-2.5 py-1.5 rounded-[8px] bg-surface">
                  <Text class="text-base text-foreground truncate flex-1">{field().name}</Text>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <Text class="text-sm text-ink-tertiary">
                      {extendedFieldTypeLabel(resolvedKind())}
                    </Text>
                    <If when={Boolean(field().id)}>
                      <ToneButton
                        label={t("common.rename")}
                        variant="ghost"
                        size="sm"
                        testID={`tables-field-mgr-edit-${field().key}`}
                        onPress={() => props.onEditExistingField(field())}
                      />
                      <ToneButton
                        label={t("common.delete")}
                        variant="ghost"
                        size="sm"
                        testID={`tables-field-mgr-del-${field().key}`}
                        onPress={() => props.onDeleteExistingField(field())}
                      />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>

      <ToneInput
        label={props.editingFieldId ? t("tables.fieldNameLabel") : t("tables.newFieldNameLabel")}
        value={props.newFieldName}
        placeholder={t("tables.fieldNamePlaceholder")}
        error={props.fieldError}
        testID="tables-new-field-input"
        onChange={props.onFieldNameChange}
      />

      <View class="gap-1">
        <Text class="text-base font-medium text-ink-secondary">{t("tables.fieldTypeLabel")}</Text>
        <StyledSelect
          items={fieldTypeItems()}
          value={props.newFieldType}
          accessibilityLabel={t("tables.fieldTypeA11y")}
          onChange={(v) => {
            if (v) props.onFieldTypeChange(v as ExtendedFieldKind);
          }}
        />
      </View>

      {/* Option Add / Rename / Color Palette Picker (select, multi_select, stage) */}
      <If when={props.newFieldType === "select" || props.newFieldType === "multi_select" || props.newFieldType === "stage"}>
        <View class="gap-2 rounded-[10px] border border-border bg-surface/60 p-2.5" testID="tables-field-options-palette">
          <Text class="text-sm font-medium text-ink-secondary">
            {zh() ? "选项与色板配置" : "Options & Palette"}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <Input
              testID="tables-field-option-add-input"
              value={newOptionLabel()}
              placeholder={zh() ? "输入新选项名称后按 Enter…" : "Add option label, press Enter…"}
              submitBehavior="submit"
              class="flex-1 min-h-8 px-2.5 rounded-[7px] bg-background border border-input text-base text-foreground placeholder:text-ink-tertiary"
              onCompositionChange={({ composing }) => optionComposing.set(composing)}
              onChange={({ value }) => newOptionLabel.set(value)}
              onSubmit={handleAddOptionItem}
            />
            <ToneButton
              label={t("common.add")}
              variant="secondary"
              size="sm"
              testID="tables-field-option-add-btn"
              onPress={handleAddOptionItem}
            />
          </View>

          <If when={props.newFieldOptionItems.length > 0}>
            <Scroll class="max-h-[160px]" contentClass="gap-1.5">
              <Each of={[...props.newFieldOptionItems]} key={(_it, idx) => `fopt-${idx}`}>
                {(opt, idx) => {
                  const spec = () => getTagToneSpec(opt().label, { [opt().label]: opt().color });
                  return (
                    <View
                      testID={`tables-field-opt-row-${idx()}`}
                      class="flex-row items-center gap-1.5 px-2 py-1 rounded-[7px] bg-background border border-border/70"
                    >
                      <View class={`px-1.5 py-0.5 rounded-[5px] shrink-0 ${spec().badgeClass}`}>
                        <Text class={`text-xs font-medium ${spec().textClass}`}>
                          {opt().color}
                        </Text>
                      </View>
                      <Input
                        value={opt().label}
                        class="flex-1 min-h-7 px-1.5 text-base text-foreground"
                        onChange={({ value }) => handleRenameOptionItem(idx(), value)}
                      />
                      <View class="flex-row items-center gap-0.5 shrink-0">
                        <Each of={[...TAG_PALETTE]} key={(p) => `pal-${idx()}-${p.canonicalColor}`}>
                          {(pal) => (
                            <Button
                              testID={`tables-field-opt-color-${idx()}-${pal().canonicalColor}`}
                              accessibilityLabel={zh() ? pal().labelZh : pal().labelEn}
                              class={`h-5 px-1.5 rounded-[4px] items-center justify-center ${
                                opt().color === pal().canonicalColor
                                  ? `outline-2 outline-ring ${pal().badgeClass}`
                                  : `${pal().badgeClass} opacity-65 hover:opacity-100`
                              }`}
                              onPress={() => handleCycleOptionColor(idx(), pal().canonicalColor)}
                            >
                              <Text class={`text-xs font-semibold ${pal().textClass}`}>
                                {pal().canonicalColor.slice(0, 1).toUpperCase()}
                              </Text>
                            </Button>
                          )}
                        </Each>
                      </View>
                      <Button
                        accessibilityLabel={t("common.delete")}
                        class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-tint-field shrink-0"
                        onPress={() => handleRemoveOptionItem(idx())}
                      >
                        <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </Scroll>
          </If>
        </View>
      </If>

      <If when={props.newFieldType === "date_range"}>
        <ToneButton
          label={
            props.newFieldReminderEnabled
              ? zh() ? "已开启截止提醒" : "Reminder enabled"
              : zh() ? "启用截止提醒" : "Enable reminder"
          }
          variant="secondary"
          size="sm"
          selected={props.newFieldReminderEnabled}
          onPress={props.onFieldReminderToggle}
        />
      </If>

      <If when={props.newFieldType === "member"}>
        <ToneButton
          label={
            props.newFieldAllowMultipleMembers
              ? zh() ? "允许多名成员" : "Multiple members allowed"
              : zh() ? "单选成员" : "Single member"
          }
          variant="secondary"
          size="sm"
          selected={props.newFieldAllowMultipleMembers}
          onPress={props.onFieldAllowMultiMembersToggle}
        />
      </If>

      <If when={props.newFieldType === "relation" || props.newFieldType === "bi_relation"}>
        <View class="gap-1">
          <If when={props.siblingTables.length > 0}>
            <StyledSelect
              items={[
                { value: "", title: t("tables.relationTargetLabel") },
                ...props.siblingTables.map((tb) => ({ value: tb.id, title: tb.name })),
              ]}
              value={props.newFieldRelationTarget}
              accessibilityLabel={t("tables.relationTargetLabel")}
              onChange={(v) => props.onFieldRelationTargetChange(v ?? "")}
            />
          </If>
          <ToneInput
            label={t("tables.relationTargetLabel")}
            value={props.newFieldRelationTarget}
            placeholder={t("tables.relationTargetPlaceholder")}
            testID="tables-relation-target-input"
            onChange={props.onFieldRelationTargetChange}
          />
        </View>
      </If>

      <If when={props.newFieldType === "rollup"}>
        <View class="gap-2" testID="tables-rollup-config">
          <StyledSelect
            items={[
              { value: "", title: zh() ? "选择关联字段…" : "Select relation field…" },
              ...(props.activeTable?.fields ?? [])
                .filter((f) => isRelationLikeFieldKind(resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key])))
                .map((f) => ({ value: f.key, title: f.name })),
            ]}
            value={props.newFieldRollupRelationKey}
            accessibilityLabel="Rollup relation field"
            onChange={(v) => props.onFieldRollupRelationKeyChange(v ?? "")}
          />
          <StyledSelect
            items={[
              { value: "count", title: "COUNT" },
              { value: "sum", title: "SUM" },
              { value: "avg", title: "AVG" },
              { value: "min", title: "MIN" },
              { value: "max", title: "MAX" },
            ]}
            value={props.newFieldRollupOp}
            accessibilityLabel="Rollup op"
            onChange={(v) => {
              if (v) props.onFieldRollupOpChange(v as RollupAggregateOp);
            }}
          />
          <If when={props.newFieldRollupOp !== "count"}>
            <ToneInput
              label={zh() ? "目标数值字段 Key" : "Target numeric field key"}
              value={props.newFieldRollupTargetKey}
              placeholder="amount"
              onChange={props.onFieldRollupTargetKeyChange}
            />
          </If>
        </View>
      </If>

      {/* Formula Config with Field-Chip Quick Insert + Real Error Message Preview */}
      <If when={props.newFieldType === "formula"}>
        <View class="gap-2" testID="tables-formula-config">
          <ToneInput
            label={zh() ? "公式表达式" : "Formula expression"}
            value={props.newFieldFormulaExpr}
            placeholder='ROUND({points} * 2, 1)  /  IF({done}, "OK", "Open")'
            testID="tables-formula-expr-input"
            onChange={props.onFieldFormulaExprChange}
          />
          <If when={(props.activeTable?.fields.length ?? 0) > 0}>
            <View class="gap-1">
              <Text class="text-sm text-ink-tertiary">
                {zh() ? "点击插入字段引用：" : "Insert field reference:"}
              </Text>
              <View class="flex-row flex-wrap gap-1">
                <Each of={props.activeTable?.fields ?? []} key={(f) => `fchip-${f.key}`}>
                  {(fld) => (
                    <Button
                      testID={`tables-formula-chip-${fld().key}`}
                      style={MOTION.press}
                      class="px-2 py-1 rounded-[5px] bg-tint-field border border-border hover:bg-tint-strong active:scale-[0.96]"
                      onPress={() =>
                        props.onFieldFormulaExprChange(`${props.newFieldFormulaExpr}{${fld().key}}`)
                      }
                    >
                      <Text class="text-sm font-mono text-foreground">{`{${fld().key}}`}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          </If>
          <If when={Boolean(formulaPreview())}>
            <View
              testID="tables-formula-preview"
              class={`px-2.5 py-1.5 rounded-[7px] border ${
                formulaPreview()!.ok ? "bg-surface border-border" : "bg-destructive/10 border-destructive/30"
              }`}
            >
              <Text
                class={`text-sm tabular-nums ${
                  formulaPreview()!.ok ? "text-ink-secondary" : "text-destructive font-medium"
                }`}
              >
                {formulaPreview()!.ok
                  ? `${zh() ? "首行预览：" : "Preview: "}${formulaPreview()!.display}`
                  : `${zh() ? "公式错误：" : "Formula error: "}${formulaPreview()!.error ?? formulaPreview()!.display}`}
              </Text>
            </View>
          </If>
        </View>
      </If>
      {/* Feishu Extended Field Options (currency, progress, rating, barcode, bi_relation, lookup, auto_number, button, ai_field) */}
      <TableFieldExtraConfig
        kind={props.newFieldType}
        activeTable={props.activeTable}
        fieldMetaByKey={props.fieldMetaByKey}
        draft={props.feishuDraft}
        onPatchDraft={props.onPatchFeishuDraft}
      />
    </ToneDialog>
  );
}
