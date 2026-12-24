import { useEffect, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { apiData, type TableFieldImpact, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TableField } from "@/types";
import { extractFieldImpactDeps, formatCsvFileSize } from "./table-modals-utils";

export interface DeleteFieldImpactModalProps {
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
  const { t, toneLocale } = useI18n();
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
            error: formatHumanError(err, tRef.current, "tables.loadFailed").message,
          });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [field, impactKey, tableId]);

  const { deps, hasImpact } = extractFieldImpactDeps(impact);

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
            locale={toneLocale}
            title={toneLocale === "zh" ? "影响检查失败" : "Impact check failed"}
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
                <ToneAlert
                  tone="destructive"
                  locale={toneLocale}
                  title={toneLocale === "zh" ? "存在依赖关系" : "Dependent items found"}
                >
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

export interface CsvImportModalProps {
  open: boolean;
  importing: boolean;
  error: string | null;
  onClose: () => void;
  onImport: (csvText: string) => Promise<void>;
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
        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "CSV 导入失败" : "CSV import failed"}
          >
            {error}
          </ToneAlert>
        )}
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
