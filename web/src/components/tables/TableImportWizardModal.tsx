import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Download,
  RotateCcw,
} from "lucide-react";
import { useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiData,
  type TableImportCommitResponse,
  type TableImportPreviewResponse,
} from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { TableField } from "@/types";
import { isFormulaField } from "./table-format";

export interface TableImportWizardModalProps {
  open: boolean;
  tableId: string;
  tableName?: string;
  fields: TableField[];
  onClose: () => void;
  onImported: (result: { batchId?: string; inserted: number; updated: number }) => void;
  onUndoBatch?: (batchId: string) => Promise<boolean | void>;
}

const IGNORE_COL = "__ignore__";
const APPEND_MODE = "__append__";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TableImportWizardModal({
  open,
  tableId,
  tableName,
  fields,
  onClose,
  onImported,
  onUndoBatch,
}: TableImportWizardModalProps) {
  const { toneLocale, t } = useI18n();

  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadedFiles, setUploadedFiles] = useState<ToneUploadFile[]>([]);
  const [csvText, setCsvText] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<TableImportPreviewResponse | null>(null);
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [upsertKeyField, setUpsertKeyField] = useState<string>(APPEND_MODE);
  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState<TableImportCommitResponse | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const writableFields = useMemo(
    () => fields.filter((f) => !isFormulaField(f) && f.type !== "auto_number"),
    [fields],
  );

  const targetFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: IGNORE_COL, label: t("tables.import.ignoreCol") },
      ...writableFields.map((f) => ({ value: f.field_key, label: `${f.name} (${f.field_key})` })),
    ],
    [t, writableFields],
  );

  const upsertOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: APPEND_MODE, label: t("tables.import.upsertNone") },
      ...writableFields.map((f) => ({ value: f.field_key, label: `${f.name} (${f.field_key})` })),
    ],
    [t, writableFields],
  );

  const steps = useMemo<ReadonlyArray<ToneStepperStep>>(
    () => [
      { id: "select", label: t("tables.import.step1") },
      { id: "map", label: t("tables.import.step2") },
      { id: "result", label: t("tables.import.step3") },
    ],
    [t],
  );

  function resetAll() {
    setStep(0);
    setSelectedFile(null);
    setUploadedFiles([]);
    setCsvText("");
    setPreview(null);
    setColumnMapping({});
    setUpsertKeyField(APPEND_MODE);
    setCommitResult(null);
    setError(null);
  }

  function handleClose() {
    if (previewing || committing || undoing) return;
    resetAll();
    onClose();
  }

  function handleDownloadTemplate() {
    const header = writableFields
      .map((f) =>
        /[",\r\n]/.test(f.field_key) ? `"${f.field_key.replace(/"/g, '""')}"` : f.field_key,
      )
      .join(",");
    const blob = new Blob([`\ufeff${header}\r\n`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${tableName || "table"}-template.csv`;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function handleFilesSelected(filesList: File[]) {
    const file = filesList[0];
    if (!file) return;
    setSelectedFile(file);
    setCsvText("");
    setError(null);
    setUploadedFiles([
      {
        id: `${file.name}-${file.size}`,
        name: file.name,
        size: formatFileSize(file.size),
        progress: 100,
        status: "done",
      },
    ]);
  }

  async function runPreview(sheetName?: string) {
    if (!tableId || previewing) return;
    if (!selectedFile && !csvText.trim()) return;
    setPreviewing(true);
    setError(null);
    try {
      const res = await apiData.previewTableImport(tableId, {
        file: selectedFile ?? undefined,
        csv: selectedFile ? undefined : csvText,
        sheet_name: sheetName,
      });
      setPreview(res);
      const nextMap: Record<string, string> = {};
      for (const header of res.headers) {
        nextMap[header] = res.suggested_mapping?.[header] || IGNORE_COL;
      }
      setColumnMapping(nextMap);
      setStep(1);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setPreviewing(false);
    }
  }

  const mappedHeaders = useMemo(
    () =>
      (preview?.headers ?? []).filter((h) => columnMapping[h] && columnMapping[h] !== IGNORE_COL),
    [columnMapping, preview?.headers],
  );

  const warningLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of preview?.warnings ?? []) {
      const col = w.column || w.field_key || "";
      if (col) map.set(`${w.row}:${col}`, w.message);
    }
    return map;
  }, [preview?.warnings]);

  async function handleCommitImport() {
    if (!tableId || !preview || committing || mappedHeaders.length === 0) return;
    setCommitting(true);
    setError(null);
    try {
      const cleanMapping: Record<string, string> = {};
      for (const h of preview.headers) {
        const target = columnMapping[h];
        if (target && target !== IGNORE_COL) {
          cleanMapping[h] = target;
        }
      }
      const res = await apiData.commitTableImport(tableId, {
        file: selectedFile ?? undefined,
        csv: selectedFile ? undefined : csvText,
        format: preview.format === "xlsx" ? "xlsx" : "csv",
        sheet_name: preview.selected_sheet,
        column_mapping: cleanMapping,
        upsert_key_field: upsertKeyField !== APPEND_MODE ? upsertKeyField : undefined,
        skip_invalid_rows: true,
      });
      setCommitResult(res);
      setStep(2);
      onImported({
        batchId: res.batch_id,
        inserted: res.inserted ?? 0,
        updated: res.updated ?? 0,
      });
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setCommitting(false);
    }
  }

  async function handleUndoImported() {
    if (!commitResult?.batch_id || !onUndoBatch || undoing) return;
    setUndoing(true);
    try {
      const ok = await onUndoBatch(commitResult.batch_id);
      if (ok !== false) {
        toneToast.success(
          t("tables.undoneToast", {
            count: (commitResult.inserted ?? 0) + (commitResult.updated ?? 0),
          }),
        );
        handleClose();
      }
    } finally {
      setUndoing(false);
    }
  }

  const allErrors = useMemo(() => {
    if (!commitResult) return [];
    const lines: string[] = [];
    for (const item of commitResult.row_errors ?? []) {
      lines.push(
        `Row ${item.row}${item.column ? ` [${item.column}]` : ""}: ${item.message}${item.raw_value ? ` ("${item.raw_value}")` : ""}`,
      );
    }
    for (const msg of commitResult.errors ?? []) {
      if (!lines.includes(msg)) lines.push(msg);
    }
    return lines;
  }, [commitResult]);

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      closeDisabled={previewing || committing || undoing}
      title={t("tables.import.title")}
      maxWidth="xl"
      footer={
        step === 0 ? (
          <>
            <ToneButton variant="secondary" size="sm" disabled={previewing} onClick={handleClose}>
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={previewing}
              disabled={!selectedFile && !csvText.trim()}
              onClick={() => void runPreview()}
            >
              {previewing ? t("tables.import.previewing") : t("tables.import.previewAction")}
              <ArrowRight
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </>
        ) : step === 1 ? (
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={committing || previewing}
              onClick={() => {
                setStep(0);
                setError(null);
              }}
            >
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("tables.import.backToStep1")}
            </ToneButton>
            <div className="flex-1" />
            <ToneStatefulButton
              variant="primary"
              size="sm"
              locale={toneLocale}
              status={committing ? "loading" : error ? "error" : "idle"}
              disabled={mappedHeaders.length === 0}
              idleLabel={t("tables.import.commitAction", { count: preview?.total_rows ?? 0 })}
              loadingLabel={t("tables.import.committing")}
              errorLabel={t("tables.import.commitAction", { count: preview?.total_rows ?? 0 })}
              onClick={() => void handleCommitImport()}
              className="tone-tabular"
            />
          </>
        ) : (
          <>
            {commitResult?.batch_id && onUndoBatch && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={undoing}
                onClick={() => void handleUndoImported()}
              >
                <RotateCcw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("tables.import.undoImport")}
              </ToneButton>
            )}
            <div className="flex-1" />
            <ToneButton variant="primary" size="sm" disabled={undoing} onClick={handleClose}>
              {t("tables.import.doneClose")}
            </ToneButton>
          </>
        )
      }
    >
      <div className="space-y-4">
        <ToneStepper steps={steps} currentIndex={step} />

        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "导入失败" : "Import failed"}
            dismissible
            onDismiss={() => setError(null)}
          >
            {error}
          </ToneAlert>
        )}

        {step === 0 && (
          <div className="space-y-3">
            <div className="flex items-center justify-end">
              <ToneButton type="button" variant="ghost" size="xs" onClick={handleDownloadTemplate}>
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("tables.import.downloadTemplate")}
              </ToneButton>
            </div>

            <ToneFileDropzone
              files={uploadedFiles}
              accept=".csv,.tsv,.xlsx,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              multiple={false}
              maxFiles={1}
              disabled={previewing}
              hint={t("tables.import.dropHint")}
              locale={toneLocale}
              onFilesSelected={handleFilesSelected}
              onRemoveFile={() => {
                setSelectedFile(null);
                setUploadedFiles([]);
              }}
            />

            <ToneCollapsible
              defaultOpen={!selectedFile && Boolean(csvText)}
              trigger={
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {t("tables.import.pasteToggle")}
                </span>
              }
            >
              <div className="pt-2">
                <ToneTextarea
                  rows={6}
                  value={csvText}
                  onChange={(e) => {
                    setCsvText(e.target.value);
                    if (e.target.value.trim()) {
                      setSelectedFile(null);
                      setUploadedFiles([]);
                    }
                    setError(null);
                  }}
                  placeholder="sku,name,price_usd&#10;SKU-101,Motor,120"
                  className="font-mono sm:text-[length:var(--tone-text-xs)]"
                />
              </div>
            </ToneCollapsible>
          </div>
        )}

        {step === 1 && preview && (
          <div className="space-y-4">
            {/* Summary Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/60 px-3 py-2 text-[length:var(--tone-text-xs)]">
              <div className="flex flex-wrap items-center gap-2">
                <ToneBadge tone="neutral" className="tone-tabular">
                  {t("tables.import.totalRows", { count: preview.total_rows })}
                </ToneBadge>
                <ToneBadge
                  tone={mappedHeaders.length > 0 ? "success" : "warning"}
                  className="tone-tabular"
                >
                  {t("tables.import.matchedSummary", {
                    matched: mappedHeaders.length,
                    total: preview.headers.length,
                  })}
                </ToneBadge>
                {preview.warnings.length > 0 && (
                  <ToneBadge tone="warning" className="tone-tabular">
                    {t("tables.import.warningsCount", { count: preview.warnings.length })}
                  </ToneBadge>
                )}
              </div>

              {preview.sheet_names && preview.sheet_names.length > 1 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[var(--tone-ink-muted)]">
                    {t("tables.import.sheetLabel")}
                  </span>
                  <div className="w-36">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={preview.selected_sheet || preview.sheet_names[0] || ""}
                      options={preview.sheet_names.map((s) => ({ value: s, label: s }))}
                      onValueChange={(sheet) => void runPreview(sheet)}
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Column Mapping Grid */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <ToneLabel>{t("tables.import.mappingTitle")}</ToneLabel>
                <div className="flex items-center gap-2">
                  <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("tables.import.upsertKeyLabel")}
                  </span>
                  <div className="w-48">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={upsertKeyField}
                      options={upsertOptions}
                      onValueChange={setUpsertKeyField}
                    />
                  </div>
                </div>
              </div>

              <ToneScrollArea
                maxHeight={192}
                className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]"
                viewportClassName="divide-y divide-[var(--tone-border-subtle)]"
              >
                {preview.headers.map((header) => {
                  const mapped = columnMapping[header] || IGNORE_COL;
                  const sampleVal = preview.sample_rows[0]?.[header] ?? "";
                  const wasAuto = Boolean(preview.suggested_mapping?.[header]);
                  return (
                    <div
                      key={header}
                      className="grid grid-cols-1 items-center gap-2 px-3 py-2 sm:grid-cols-[1fr_auto_1fr]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                            {header}
                          </span>
                          <ToneBadge
                            tone={
                              mapped !== IGNORE_COL ? (wasAuto ? "success" : "neutral") : "warning"
                            }
                          >
                            {mapped !== IGNORE_COL
                              ? t("tables.import.autoMatched")
                              : t("tables.import.unmatched")}
                          </ToneBadge>
                        </div>
                        {sampleVal && (
                          <p className="truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            {sampleVal}
                          </p>
                        )}
                      </div>
                      <ArrowRight
                        className="hidden h-3.5 w-3.5 text-[var(--tone-ink-faint)] sm:block"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <ToneSelect
                        size="sm"
                        locale={toneLocale}
                        value={mapped}
                        options={targetFieldOptions}
                        aria-label={`${t("tables.import.targetField")}: ${header}`}
                        onValueChange={(next) =>
                          setColumnMapping((prev) => ({ ...prev, [header]: next }))
                        }
                      />
                    </div>
                  );
                })}
              </ToneScrollArea>
            </div>

            {/* Top-5 Sample Preview */}
            {preview.sample_rows.length > 0 && mappedHeaders.length > 0 && (
              <div className="space-y-1.5">
                <ToneLabel>
                  {t("tables.import.sampleTitle", { count: preview.sample_rows.length })}
                </ToneLabel>
                <ToneTable density="compact" bordered>
                  <ToneTableHeader>
                    <ToneTableRow>
                      <ToneTableHead className="tone-tabular">#</ToneTableHead>
                      {mappedHeaders.map((h) => {
                        const targetKey = columnMapping[h];
                        const f = writableFields.find((fld) => fld.field_key === targetKey);
                        return (
                          <ToneTableHead key={h} className="whitespace-nowrap">
                            {f?.name || targetKey}
                          </ToneTableHead>
                        );
                      })}
                    </ToneTableRow>
                  </ToneTableHeader>
                  <ToneTableBody>
                    {preview.sample_rows.slice(0, 5).map((row, idx) => (
                      <ToneTableRow key={idx}>
                        <ToneTableCell className="tone-tabular font-mono text-[var(--tone-ink-faint)]">
                          {idx + 1}
                        </ToneTableCell>
                        {mappedHeaders.map((h) => {
                          const warnMsg =
                            warningLookup.get(`${idx + 2}:${h}`) ||
                            warningLookup.get(`${idx + 2}:${columnMapping[h]}`);
                          return (
                            <ToneTableCell
                              key={h}
                              title={warnMsg}
                              className={toneCn(
                                "max-w-[180px] truncate",
                                warnMsg
                                  ? "bg-[var(--tone-warning-soft)] text-[var(--tone-warning-ink)]"
                                  : "text-[var(--tone-ink-secondary)]",
                              )}
                            >
                              {row[h] || "—"}
                            </ToneTableCell>
                          );
                        })}
                      </ToneTableRow>
                    ))}
                  </ToneTableBody>
                </ToneTable>
              </div>
            )}
          </div>
        )}

        {step === 2 && commitResult && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-[var(--tone-ink)]">
              <CheckCircle2
                className="h-5 w-5 text-[var(--tone-success)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="text-[length:var(--tone-text-sm)] font-medium">
                {t("tables.import.step3")}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {[
                { label: t("tables.import.resultInserted"), value: commitResult.inserted ?? 0 },
                { label: t("tables.import.resultUpdated"), value: commitResult.updated ?? 0 },
                { label: t("tables.import.resultSkipped"), value: commitResult.skipped ?? 0 },
                {
                  label: t("tables.import.resultErrors"),
                  value: allErrors.length,
                  warn: allErrors.length > 0,
                },
              ].map((stat) => (
                <ToneCard key={stat.label} variant="subtle" radius="md" className="px-3 py-2.5">
                  <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {stat.label}
                  </div>
                  <div
                    className={toneCn(
                      "tone-tabular mt-1 text-[length:var(--tone-text-lg)] font-semibold",
                      stat.warn ? "text-[var(--tone-warning-ink)]" : "text-[var(--tone-ink)]",
                    )}
                  >
                    {stat.value}
                  </div>
                </ToneCard>
              ))}
            </div>

            {allErrors.length > 0 && (
              <ToneCollapsible
                defaultOpen={allErrors.length <= 5}
                trigger={
                  <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
                    <AlertTriangle
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.import.errorDetails", { count: allErrors.length })}
                  </span>
                }
              >
                <div className="space-y-2 pt-2">
                  <div className="flex justify-end">
                    <ToneCopyButton
                      value={allErrors.join("\n")}
                      label={t("tables.import.copyErrors")}
                      size="xs"
                      variant="secondary"
                      locale={toneLocale}
                    />
                  </div>
                  <ToneScrollArea
                    maxHeight={160}
                    className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
                    viewportClassName="p-2.5"
                  >
                    <ul className="space-y-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {allErrors.map((errLine, idx) => (
                        <li key={idx}>{errLine}</li>
                      ))}
                    </ul>
                  </ToneScrollArea>
                </div>
              </ToneCollapsible>
            )}
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
