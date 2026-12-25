import { useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { deriveIdentifierFromName, shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import type { TableField, TableFieldType, TableSummary } from "@/types";
import { isRelationField, normalizeFieldTypeForSubmit } from "./table-format";
import {
  type FieldFormState,
  type UiFieldType,
  buildFieldSubmitPayload,
  createInitialFieldFormState,
  getAllowedEditTypes,
  validateFieldForm,
} from "./table-modals-utils";
import { TableFieldTypeConfigSection } from "./TableFieldTypeConfigSection";

export { DeleteFieldImpactModal, TableCsvImportModal } from "./TableSecondaryModals";

export interface FieldModalProps {
  open: boolean;
  tableId?: string;
  fields?: TableField[];
  tables?: TableSummary[];
  editingField: TableField | null;
  fieldTypeOptions?: ReadonlyArray<ToneSelectOption>;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmitCreate: (payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) => Promise<void>;
  onSubmitEdit: (
    fieldId: string,
    payload: {
      name: string;
      type?: TableFieldType;
      options: Record<string, unknown>;
      merge_options?: boolean;
      sensitive: boolean;
    },
  ) => Promise<void>;
  onToggleFieldIndex?: (fieldId: string, enable: boolean) => Promise<void>;
}

export function TableFieldModal({
  open,
  tableId = "",
  fields = [],
  tables = [],
  editingField,
  submitting,
  error,
  onClose,
  onSubmitCreate,
  onSubmitEdit,
  onToggleFieldIndex,
}: FieldModalProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const isEdit = Boolean(editingField);
  const formKey = open ? `${editingField?.id ?? "__new__"}` : "__closed__";
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [targetFieldsCache, setTargetFieldsCache] = useState<Record<string, TableField[]>>({});
  const [formState, setFormState] = useState<FieldFormState>(() =>
    createInitialFieldFormState("", null),
  );

  const activeForm =
    formState.key === formKey ? formState : createInitialFieldFormState(formKey, editingField);
  const { fieldKey, name, type, linkFieldKey } = activeForm;

  const patchForm = (patch: Partial<FieldFormState>) => {
    setLocalError(null);
    setFormState({ ...activeForm, ...patch, key: formKey });
  };

  // Full grouped 16 field types
  const allGroupedTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "text", label: t("tables.fieldType.text"), group: t("tables.fieldGroup.basic") },
      {
        value: "long_text",
        label: t("tables.fieldType.longText"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "number", label: t("tables.fieldType.number"), group: t("tables.fieldGroup.basic") },
      {
        value: "currency",
        label: t("tables.fieldType.currency"),
        group: t("tables.fieldGroup.basic"),
      },
      {
        value: "percent",
        label: t("tables.fieldType.percent"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "date", label: t("tables.fieldType.date"), group: t("tables.fieldGroup.basic") },
      {
        value: "datetime",
        label: t("tables.fieldType.datetime"),
        group: t("tables.fieldGroup.basic"),
      },
      {
        value: "checkbox",
        label: t("tables.fieldType.checkbox"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "url", label: t("tables.fieldType.url"), group: t("tables.fieldGroup.basic") },
      { value: "email", label: t("tables.fieldType.email"), group: t("tables.fieldGroup.basic") },
      {
        value: "single_select",
        label: t("tables.fieldType.select"),
        group: t("tables.fieldGroup.choice"),
      },
      {
        value: "multi_select",
        label: t("tables.fieldType.multiSelect"),
        group: t("tables.fieldGroup.choice"),
      },
      {
        value: "user",
        label: t("tables.fieldType.user"),
        group: t("tables.fieldGroup.choice"),
      },
      {
        value: "attachment",
        label: t("tables.fieldType.attachment"),
        group: t("tables.fieldGroup.choice"),
      },
      { value: "link", label: t("tables.fieldType.link"), group: t("tables.fieldGroup.relation") },
      {
        value: "lookup",
        label: t("tables.fieldType.lookup"),
        group: t("tables.fieldGroup.relation"),
      },
      {
        value: "rollup",
        label: t("tables.fieldType.rollup"),
        group: t("tables.fieldGroup.relation"),
      },
      {
        value: "formula",
        label: t("tables.fieldType.formula"),
        group: t("tables.fieldGroup.relation"),
      },
      {
        value: "ai",
        label: t("tables.fieldType.ai"),
        group: t("tables.fieldGroup.relation"),
      },
    ],
    [t],
  );

  const allowedEditTypes = useMemo(
    () => (editingField ? getAllowedEditTypes(editingField.type) : []),
    [editingField],
  );

  const editTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      allowedEditTypes.map((ft) => {
        const matched = allGroupedTypeOptions.find((opt) => opt.value === ft);
        return { value: ft, label: matched?.label || ft };
      }),
    [allGroupedTypeOptions, allowedEditTypes],
  );

  const linkableTables = useMemo(() => tables.filter((tb) => tb.id !== tableId), [tableId, tables]);

  const linkColumnsInTable = useMemo(
    () => fields.filter((f) => isRelationField(f) && f.id !== editingField?.id),
    [editingField?.id, fields],
  );

  const selectedLinkColumn = useMemo(
    () => linkColumnsInTable.find((f) => f.field_key === linkFieldKey) ?? null,
    [linkColumnsInTable, linkFieldKey],
  );

  const lookupTargetTableId =
    typeof selectedLinkColumn?.options?.target_table_id === "string"
      ? selectedLinkColumn.options.target_table_id
      : "";

  const loadingTargetFields =
    open &&
    (type === "lookup" || type === "rollup") &&
    Boolean(lookupTargetTableId) &&
    !targetFieldsCache[lookupTargetTableId];

  // Fetch target table fields when configuring lookup / rollup
  useEffect(() => {
    if (!loadingTargetFields || !lookupTargetTableId) return;
    let active = true;
    const controller = new AbortController();
    api
      .getTable(lookupTargetTableId, { signal: controller.signal })
      .then((res) => {
        if (active) {
          setTargetFieldsCache((prev) => ({ ...prev, [lookupTargetTableId]: res.fields ?? [] }));
        }
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setTargetFieldsCache((prev) => ({ ...prev, [lookupTargetTableId]: [] }));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [loadingTargetFields, lookupTargetTableId]);

  const targetFields = lookupTargetTableId ? (targetFieldsCache[lookupTargetTableId] ?? []) : [];

  const { keyValid, canSubmit } = validateFieldForm(activeForm, isEdit);

  const imeCompositionProps = {
    onCompositionStart: () => {
      isComposingRef.current = true;
    },
    onCompositionEnd: () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = Date.now();
    },
  };

  function handleFieldInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      shouldIgnoreEnterForIME(e, isComposingRef.current, lastCompositionEndAtRef.current)
    ) {
      return;
    }
    if (e.key !== "Enter") return;
    if (!canSubmit || submitting) return;
    e.preventDefault();
    handleSubmit();
  }

  function handleSubmit() {
    const built = buildFieldSubmitPayload(activeForm, editingField);
    if (!built.ok) {
      if (built.errorCode === "invalid_field_key") {
        setLocalError(td("tables.ext.fieldKeyInvalid"));
      }
      return;
    }
    if (built.mode === "edit") {
      void onSubmitEdit(built.fieldId, built.payload);
    } else {
      void onSubmitCreate(built.payload);
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      closeDisabled={submitting}
      title={isEdit ? td("tables.ext.editField") : t("tables.createFieldTitle")}
      maxWidth={type === "formula" ? "lg" : "md"}
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            loading={submitting}
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {isEdit ? t("common.save") : t("common.add")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-4">
        {(localError || error) && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "字段配置无效" : "Invalid field configuration"}
          >
            {localError || error}
          </ToneAlert>
        )}

        <div className="space-y-3">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-name" required>
              {t("tables.fieldName")}
            </ToneLabel>
            <ToneInput
              id="tbl-field-name"
              value={name}
              onChange={(e) => patchForm({ name: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                handleFieldInputKeyDown(e);
              }}
              placeholder={t("tables.fieldNamePlaceholder")}
            />
          </div>

          <ToneL2Disclosure
            label={t("l2.advancedIdentifier")}
            count={!isEdit && fieldKey.trim() ? 1 : undefined}
            open={!keyValid ? true : undefined}
            locale={toneLocale}
          >
            <div className="space-y-1.5">
              <ToneLabel
                htmlFor="tbl-field-key"
                optionalLabel={!isEdit ? t("common.optional") : undefined}
              >
                {t("tables.fieldKey")}
              </ToneLabel>
              <ToneInput
                id="tbl-field-key"
                value={fieldKey}
                disabled={isEdit}
                error={!keyValid ? td("tables.ext.fieldKeyInvalid") : undefined}
                onChange={(e) => patchForm({ fieldKey: e.target.value })}
                {...imeCompositionProps}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  handleFieldInputKeyDown(e);
                }}
                placeholder={
                  !isEdit
                    ? deriveIdentifierFromName(name, "field_key") ||
                      td("tables.ext.fieldKeyAutoHint")
                    : t("tables.fieldKeyPlaceholder")
                }
                className="font-mono"
              />
            </div>
          </ToneL2Disclosure>
        </div>

        {/* Field Type Selector (all 16 grouped types on create; safe promotions on edit) */}
        {!isEdit ? (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-type">{t("tables.fieldType")}</ToneLabel>
            <ToneSelect
              id="tbl-field-type"
              value={type}
              options={allGroupedTypeOptions}
              locale={toneLocale}
              onValueChange={(val) => patchForm({ type: val as UiFieldType })}
            />
          </div>
        ) : editTypeOptions.length > 0 ? (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-type-edit">{t("tables.fieldType")}</ToneLabel>
            <ToneSelect
              id="tbl-field-type-edit"
              value={normalizeFieldTypeForSubmit(type as TableFieldType)}
              options={editTypeOptions}
              locale={toneLocale}
              onValueChange={(val) => patchForm({ type: val as UiFieldType })}
            />
          </div>
        ) : null}

        <TableFieldTypeConfigSection
          formKey={formKey}
          tableId={tableId}
          fields={fields}
          editingField={editingField}
          form={activeForm}
          linkableTables={linkableTables}
          linkColumnsInTable={linkColumnsInTable}
          lookupTargetTableId={lookupTargetTableId}
          loadingTargetFields={loadingTargetFields}
          targetFields={targetFields}
          submitting={submitting}
          imeCompositionProps={imeCompositionProps}
          onFieldInputKeyDown={handleFieldInputKeyDown}
          onPatchForm={patchForm}
          onToggleFieldIndex={onToggleFieldIndex}
        />
      </div>
    </ToneDialog>
  );
}
