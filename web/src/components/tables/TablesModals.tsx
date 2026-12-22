import { useEffect, useRef, useState } from "react";

import { isAbortError } from "@/api";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { apiData, type TableFieldImpact, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  deriveIdentifierFromName,
  isValidFieldKey,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import type { TableField, TableFieldType } from "@/types";
import {
  extractSelectChoices,
  getFormulaExpr,
  isSingleSelectField,
  normalizeFieldTypeForSubmit,
} from "./table-format";

interface FieldModalProps {
  open: boolean;
  editingField: TableField | null;
  fieldTypeOptions: ReadonlyArray<ToneSelectOption>;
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
    payload: { name: string; options: Record<string, unknown>; sensitive: boolean },
  ) => Promise<void>;
  onToggleFieldIndex?: (fieldId: string, enable: boolean) => Promise<void>;
}

export function TableFieldModal({
  open,
  editingField,
  fieldTypeOptions,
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

  const [formState, setFormState] = useState<{
    key: string;
    fieldKey: string;
    name: string;
    type: TableFieldType;
    currency: string;
    formula: string;
    choices: string;
    sensitive: boolean;
  }>({
    key: "",
    fieldKey: "",
    name: "",
    type: "text",
    currency: "USD",
    formula: "",
    choices: "",
    sensitive: false,
  });

  const activeForm =
    formState.key === formKey
      ? formState
      : {
          key: formKey,
          fieldKey: editingField?.field_key ?? "",
          name: editingField?.name ?? "",
          type: editingField
            ? normalizeFieldTypeForSubmit(editingField.type)
            : ("text" as TableFieldType),
          currency:
            typeof editingField?.options?.currency === "string"
              ? editingField.options.currency
              : "USD",
          formula: editingField ? getFormulaExpr(editingField) : "",
          choices: editingField ? extractSelectChoices(editingField).join(", ") : "",
          sensitive: Boolean(editingField?.sensitive),
        };

  const { fieldKey, name, type, currency, formula, choices, sensitive } = activeForm;
  const patchForm = (patch: Partial<typeof activeForm>) => {
    setLocalError(null);
    setFormState({ ...activeForm, ...patch, key: formKey });
  };
  const trimmedKey = fieldKey.trim();
  const keyValid = isEdit || trimmedKey === "" || isValidFieldKey(trimmedKey);
  const canSubmit = Boolean(name.trim()) && keyValid;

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
    if (!name.trim()) return;
    const resolvedKey = isEdit
      ? editingField!.field_key
      : trimmedKey || deriveIdentifierFromName(name, "field_key");
    if (!isEdit && resolvedKey && !isValidFieldKey(resolvedKey)) {
      setLocalError(td("tables.ext.fieldKeyInvalid"));
      return;
    }
    const options: Record<string, unknown> = { ...editingField?.options };
    if (type === "currency") {
      options.currency = currency.trim().toUpperCase() || "USD";
    } else if (type === "formula") {
      if (formula.trim()) {
        options.expression = formula.trim();
      } else {
        delete options.expression;
        delete options.formula;
      }
    } else if (isSingleSelectField(type)) {
      options.choices = choices
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (editingField) {
      void onSubmitEdit(editingField.id, { name: name.trim(), options, sensitive });
    } else {
      void onSubmitCreate({
        field_key: resolvedKey,
        name: name.trim(),
        type: normalizeFieldTypeForSubmit(type),
        options,
        sensitive,
      });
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
      maxWidth="md"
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
        {(localError || error) && <ToneAlert tone="destructive">{localError || error}</ToneAlert>}

        <div className="grid gap-4 sm:grid-cols-2">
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
                  ? deriveIdentifierFromName(name, "field_key") || td("tables.ext.fieldKeyAutoHint")
                  : t("tables.fieldKeyPlaceholder")
              }
              className="font-mono"
            />
          </div>
        </div>

        {!isEdit && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-type">{t("tables.fieldType")}</ToneLabel>
            <ToneSelect
              id="tbl-field-type"
              value={type}
              options={fieldTypeOptions}
              locale={toneLocale}
              onValueChange={(val) => patchForm({ type: val as TableFieldType })}
            />
          </div>
        )}

        {type === "currency" && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-currency">{t("tables.fieldCurrency")}</ToneLabel>
            <ToneInput
              id="tbl-field-currency"
              value={currency}
              onChange={(e) => patchForm({ currency: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                handleFieldInputKeyDown(e);
              }}
              placeholder="USD"
              className="font-mono"
            />
          </div>
        )}

        {type === "formula" && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-formula">{t("tables.fieldFormula")}</ToneLabel>
            <ToneInput
              id="tbl-field-formula"
              value={formula}
              onChange={(e) => patchForm({ formula: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                handleFieldInputKeyDown(e);
              }}
              placeholder={t("tables.fieldFormulaPlaceholder")}
              className="font-mono"
            />
          </div>
        )}

        {isSingleSelectField(type) && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-choices">{t("tables.fieldOptions")}</ToneLabel>
            <ToneInput
              id="tbl-field-choices"
              value={choices}
              onChange={(e) => patchForm({ choices: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                handleFieldInputKeyDown(e);
              }}
              placeholder={t("tables.fieldOptionsPlaceholder")}
            />
          </div>
        )}

        <ToneCollapsible
          key={formKey}
          defaultOpen={sensitive || Boolean(editingField?.indexed)}
          trigger={
            <span className="text-[var(--tone-ink-secondary)]">{t("setup.provider.advanced")}</span>
          }
          className="border-t border-[var(--tone-border-subtle)] pt-2"
        >
          <div className="space-y-3 pt-1">
            <ToneSwitch
              checked={sensitive}
              onCheckedChange={(v) => patchForm({ sensitive: v })}
              label={t("tables.fieldSensitive")}
            />

            {editingField && onToggleFieldIndex && (
              <ToneSwitch
                checked={Boolean(editingField.indexed)}
                disabled={submitting}
                onCheckedChange={(v) => void onToggleFieldIndex(editingField.id, v)}
                label={td("tables.ext.fieldIndexed")}
              />
            )}
          </div>
        </ToneCollapsible>
      </div>
    </ToneDialog>
  );
}

interface DeleteFieldImpactModalProps {
  open: boolean;
  tableId: string;
  field: TableField | null;
  deleting: boolean;
  onClose: () => void;
  onConfirmDelete: (field: TableField, force: boolean) => Promise<void>;
}

export function DeleteFieldImpactModal({
  open,
  tableId,
  field,
  deleting,
  onClose,
  onConfirmDelete,
}: DeleteFieldImpactModalProps) {
  const { t } = useI18n();
  const td = useDataT();
  const [impactRetryTick, setImpactRetryTick] = useState(0);
  const impactKey = open && field && tableId ? `${tableId}:${field.id}:${impactRetryTick}` : null;
  const [impactState, setImpactState] = useState<{
    key: string | null;
    data: TableFieldImpact | null;
    error: string | null;
  }>({ key: null, data: null, error: null });
  const [forceState, setForceState] = useState<{ key: string | null; force: boolean }>({
    key: null,
    force: false,
  });
  const impact = impactState.key === impactKey ? impactState.data : null;
  const impactError = impactState.key === impactKey ? impactState.error : null;
  const loadingImpact = impactKey !== null && impactState.key !== impactKey;
  const forceConfirmed = forceState.key === impactKey ? forceState.force : false;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (!impactKey || !field) return;
    let active = true;
    const controller = new AbortController();
    apiData
      .getFieldImpact(tableId, field.id, { signal: controller.signal })
      .then((res) => {
        if (active) setImpactState({ key: impactKey, data: res, error: null });
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setImpactState({
            key: impactKey,
            data: null,
            error: err instanceof Error ? err.message : tRef.current("tables.loadFailed"),
          });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [field, impactKey, tableId]);

  const deps = [
    ...(impact?.dependent_fields ?? []).map((dep) => {
      if (typeof dep === "string") return dep;
      const label = dep.name || dep.field_key || dep.field_id || "";
      return dep.reason ? `${label} (${dep.reason})` : label;
    }),
    ...(impact?.dependent_views ?? []).map((dep) => {
      if (typeof dep === "string") return dep;
      const label = dep.name || dep.view_id || "";
      return dep.reason ? `${label} (${dep.reason})` : label;
    }),
  ].filter(Boolean);
  const hasImpact = Boolean(impact?.has_impact || deps.length > 0);

  return (
    <ToneDialog
      open={open && Boolean(field)}
      role="alertdialog"
      onClose={() => {
        if (!deleting) onClose();
      }}
      closeDisabled={deleting}
      title={field ? td("tables.ext.deleteFieldTitle", { name: field.name }) : ""}
      maxWidth="sm"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={deleting} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          {field && (
            <ToneButton
              variant="destructive"
              size="sm"
              loading={deleting}
              disabled={loadingImpact || (hasImpact && !forceConfirmed)}
              onClick={() => void onConfirmDelete(field, hasImpact && forceConfirmed)}
            >
              {t("common.delete")}
            </ToneButton>
          )}
        </>
      }
    >
      <div className="space-y-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
        <p>{td("tables.ext.deleteFieldConfirm")}</p>
        {loadingImpact ? (
          <div className="py-2">
            <ToneSkeleton variant="text" lines={2} />
          </div>
        ) : impactError ? (
          <ToneAlert
            tone="warning"
            action={
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => setImpactRetryTick((n) => n + 1)}
              >
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {impactError}
          </ToneAlert>
        ) : (
          hasImpact && (
            <div className="space-y-2.5">
              {deps.length > 0 && (
                <ToneAlert tone="destructive">
                  {td("tables.ext.deleteFieldDeps", { deps: deps.join(", ") })}
                </ToneAlert>
              )}
              <ToneCheckbox
                size="sm"
                checked={forceConfirmed}
                onCheckedChange={(v) => setForceState({ key: impactKey, force: v })}
                label={td("tables.ext.forceDeleteField")}
              />
            </div>
          )
        )}
      </div>
    </ToneDialog>
  );
}

interface CsvImportModalProps {
  open: boolean;
  importing: boolean;
  error: string | null;
  onClose: () => void;
  onImport: (csvText: string) => Promise<void>;
}

function formatCsvFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TableCsvImportModal({
  open,
  importing,
  error,
  onClose,
  onImport,
}: CsvImportModalProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const [csvState, setCsvState] = useState<{
    open: boolean;
    text: string;
    files: ToneUploadFile[];
  }>({
    open: false,
    text: "",
    files: [],
  });
  const csvText = csvState.open === open && open ? csvState.text : "";
  const uploadedFiles = csvState.open === open && open ? csvState.files : [];
  const setCsvText = (text: string) =>
    setCsvState((prev) => ({
      open,
      text,
      files: prev.open === open ? prev.files : [],
    }));

  async function handleFilesSelected(files: File[]) {
    const file = files[0];
    if (!file) return;
    const text = await file.text();
    setCsvState({
      open,
      text,
      files: [
        {
          id: `${file.name}-${file.size}`,
          name: file.name,
          size: formatCsvFileSize(file.size),
          progress: 100,
          status: "done",
        },
      ],
    });
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!importing) onClose();
      }}
      closeDisabled={importing}
      title={td("tables.ext.importCsvTitle")}
      maxWidth="lg"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={importing} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            loading={importing}
            disabled={!csvText.trim()}
            onClick={() => void onImport(csvText)}
          >
            {td("tables.ext.importCsvSubmit")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-3">
        {error && <ToneAlert tone="destructive">{error}</ToneAlert>}
        <ToneFileDropzone
          files={uploadedFiles}
          accept=".csv,text/csv"
          multiple={false}
          maxFiles={1}
          disabled={importing}
          hint={td("tables.ext.importCsvHint")}
          locale={toneLocale}
          onFilesSelected={(files) => void handleFilesSelected(files)}
          onRemoveFile={() => setCsvState({ open, text: "", files: [] })}
        />
        <ToneTextarea
          rows={8}
          value={csvText}
          onChange={(e) => setCsvText(e.target.value)}
          placeholder="sku,name,price_usd&#10;SKU-101,Motor,120"
          className="font-mono"
        />
      </div>
    </ToneDialog>
  );
}
