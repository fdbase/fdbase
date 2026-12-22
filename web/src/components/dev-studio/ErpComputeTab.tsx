import { Cpu, Database, Download, Play, Plus, Server } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneMeter } from "@/components/ui/meter";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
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
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ComputeNodeItem, ERPConnectorItem, ERPDriver, ERPQueryResponse } from "@/types";

function computeStatusTone(status?: string): ToneBadgeTone {
  if (status === "online") return "neutral";
  if (status === "draining") return "warning";
  return "destructive";
}

function computeStatusLabelKey(status?: string): TranslationKey {
  if (status === "online") return "devStudio.compute.status.online";
  if (status === "draining") return "devStudio.compute.status.draining";
  return "devStudio.compute.status.offline";
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  const str = String(val);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export interface ErpComputeTabProps {
  erpConnectors: ERPConnectorItem[];
  computeNodes: ComputeNodeItem[];
  onErpConnectorsChange: (updater: (prev: ERPConnectorItem[]) => ERPConnectorItem[]) => void;
}

export function ErpComputeTab({
  erpConnectors,
  computeNodes,
  onErpConnectorsChange,
}: ErpComputeTabProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [selectedErpId, setSelectedErpId] = useState<string>(erpConnectors[0]?.id ?? "");
  const [sqlText, setSqlText] = useState("SELECT * FROM orders LIMIT 20");
  const [runningSql, setRunningSql] = useState(false);
  const [sqlResult, setSqlResult] = useState<ERPQueryResponse | null>(null);
  const [sqlError, setSqlError] = useState<string | null>(null);

  // Register ERP dialog
  const [erpDialogOpen, setErpDialogOpen] = useState(false);
  const [creatingErp, setCreatingErp] = useState(false);
  const [erpDialogError, setErpDialogError] = useState<string | null>(null);
  const [erpSlug, setErpSlug] = useState("");
  const [erpDriver, setErpDriver] = useState<ERPDriver>("postgres");
  const [erpDsn, setErpDsn] = useState("");
  const [erpTables, setErpTables] = useState("orders, customers");
  const [erpRowLimit, setErpRowLimit] = useState("200");
  const [erpTimeoutMs, setErpTimeoutMs] = useState("5000");

  const effectiveErpId =
    selectedErpId && erpConnectors.some((c) => c.id === selectedErpId)
      ? selectedErpId
      : (erpConnectors[0]?.id ?? "");
  const selectedErp = erpConnectors.find((c) => c.id === effectiveErpId) ?? null;

  const erpDriverOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "postgres", label: "PostgreSQL (Read-Only)" },
      { value: "mysql", label: "MySQL (Read-Only)" },
    ],
    [],
  );

  const erpSelectorOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      erpConnectors.map((c) => ({
        value: c.id,
        label: `${c.slug} (${c.driver})`,
      })),
    [erpConnectors],
  );

  async function handleCreateErp() {
    if (creatingErp) return;
    const slug = erpSlug.trim();
    const dsn = erpDsn.trim();
    const tables = erpTables
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!slug || !dsn || tables.length === 0) {
      setErpDialogError(t("devStudio.erp.dialog.requiredError"));
      return;
    }
    setCreatingErp(true);
    setErpDialogError(null);
    try {
      const created = await api.createERPConnector({
        slug,
        driver: erpDriver,
        dsn,
        allowed_tables: tables,
        row_limit: Number(erpRowLimit) || 200,
        timeout_ms: Number(erpTimeoutMs) || 5000,
        enabled: true,
      });
      onErpConnectorsChange((prev) => [created, ...prev]);
      setSelectedErpId(created.id);
      setErpDialogOpen(false);
      setErpSlug("");
      setErpDsn("");
      toneToast.success(t("devStudio.erp.createdToast", { slug: created.slug }));
    } catch (err) {
      setErpDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingErp(false);
    }
  }

  async function handleRunErpQuery() {
    if (!effectiveErpId || !sqlText.trim() || runningSql) return;
    setRunningSql(true);
    setSqlError(null);
    try {
      const res = await api.queryERPConnector(effectiveErpId, sqlText.trim());
      setSqlResult(res);
    } catch (err) {
      setSqlResult(null);
      setSqlError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningSql(false);
    }
  }

  function handleExportCsv() {
    if (!sqlResult || sqlResult.columns.length === 0) return;
    const header = sqlResult.columns.map(escapeCsvCell).join(",");
    const body = sqlResult.rows.map((row) =>
      sqlResult.columns.map((_, idx) => escapeCsvCell(row[idx])).join(","),
    );
    const csv = [header, ...body].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${selectedErp?.slug || "erp-query"}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    toneToast.success(tOps("ops.devStudio.erp.exportedToast"));
  }

  function handleErpDialogKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleCreateErp();
    }
  }

  return (
    <div className="space-y-5">
      {/* Read-Only ERP Workbench */}
      <ToneCard>
        <ToneCardHeader>
          <ToneCardTitle className="flex items-center gap-2">
            <Database
              className="h-4 w-4 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("devStudio.erp.title")}
          </ToneCardTitle>
          <ToneButton
            variant={erpConnectors.length === 0 ? "primary" : "secondary"}
            size="sm"
            onClick={() => {
              setErpDialogError(null);
              setErpDialogOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("devStudio.erp.newBtn")}
          </ToneButton>
        </ToneCardHeader>
        <ToneCardContent className="space-y-4">
          {erpConnectors.length === 0 ? (
            <ToneEmptyState compact illustration="empty" title={t("devStudio.erp.empty")} />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <ToneField
                  controlId="erp-connector-select"
                  label={t("devStudio.erp.selectConnector")}
                >
                  <ToneSelect
                    id="erp-connector-select"
                    size="sm"
                    value={effectiveErpId}
                    onValueChange={setSelectedErpId}
                    options={erpSelectorOptions}
                    aria-label={t("devStudio.erp.selectConnector")}
                  />
                </ToneField>
                {selectedErp && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span>{tOps("ops.devStudio.erp.clickTableHint")}</span>
                      <span className="font-sans tone-tabular">
                        {selectedErp.row_limit} rows · {selectedErp.timeout_ms}ms
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {selectedErp.allowed_tables.map((tbl) => (
                        <ToneButton
                          key={tbl}
                          variant="secondary"
                          size="xs"
                          className="font-mono"
                          onClick={() => setSqlText(`SELECT * FROM ${tbl} LIMIT 20`)}
                        >
                          {tbl}
                        </ToneButton>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <ToneField controlId="erp-sql-input" label={t("devStudio.erp.sqlLabel")}>
                  <ToneTextarea
                    id="erp-sql-input"
                    rows={4}
                    value={sqlText}
                    onChange={(e) => setSqlText(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        (e.metaKey || e.ctrlKey) &&
                        e.key === "Enter" &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229
                      ) {
                        e.preventDefault();
                        void handleRunErpQuery();
                      }
                    }}
                    placeholder={t("devStudio.erp.sqlPlaceholder")}
                    className="font-mono!"
                  />
                </ToneField>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ToneButton
                      variant="primary"
                      size="sm"
                      loading={runningSql}
                      disabled={!effectiveErpId || !sqlText.trim()}
                      onClick={() => void handleRunErpQuery()}
                    >
                      <Play
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {runningSql ? t("devStudio.erp.running") : t("devStudio.erp.runQuery")}
                    </ToneButton>
                    <span className="hidden items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:inline-flex">
                      <ToneKbd>
                        {typeof navigator !== "undefined" &&
                        /Mac|iPhone|iPad|iPod/i.test(
                          navigator.platform || navigator.userAgent || "",
                        )
                          ? "⌘↵"
                          : "Ctrl+↵"}
                      </ToneKbd>
                    </span>
                  </div>

                  {sqlResult && (
                    <div className="flex items-center gap-2">
                      <ToneBadge tone="neutral" className="tone-tabular">
                        {t("devStudio.erp.queryStats", { rows: sqlResult.row_count })}
                        {typeof sqlResult.duration_ms === "number"
                          ? ` · ${sqlResult.duration_ms}ms`
                          : ""}
                      </ToneBadge>
                      {sqlResult.rows.length > 0 && (
                        <ToneButton variant="secondary" size="xs" onClick={handleExportCsv}>
                          <Download
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {tOps("ops.devStudio.erp.exportCsv")}
                        </ToneButton>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {sqlError && (
                <ToneAlert
                  tone="destructive"
                  title={t("devStudio.erp.queryBlocked")}
                  dismissible
                  onDismiss={() => setSqlError(null)}
                  action={
                    <ToneButton variant="ghost" size="xs" onClick={() => void handleRunErpQuery()}>
                      {t("common.retry")}
                    </ToneButton>
                  }
                >
                  {sqlError}
                </ToneAlert>
              )}

              {sqlResult &&
                (sqlResult.rows.length === 0 ? (
                  <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                    {t("devStudio.erp.noRows")}
                  </p>
                ) : (
                  <ToneTable
                    bordered={false}
                    density="compact"
                    stickyHeader
                    wrapperClassName="max-h-[300px] rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
                  >
                    <ToneTableHeader>
                      <ToneTableRow>
                        {sqlResult.columns.map((col, idx) => (
                          <ToneTableHead key={`${col}-${idx}`} className="font-mono">
                            {col}
                          </ToneTableHead>
                        ))}
                      </ToneTableRow>
                    </ToneTableHeader>
                    <ToneTableBody>
                      {sqlResult.rows.map((row, rIdx) => (
                        <ToneTableRow key={rIdx}>
                          {sqlResult.columns.map((_, cIdx) => {
                            const val = row[cIdx];
                            return (
                              <ToneTableCell
                                key={cIdx}
                                className="tone-tabular max-w-[240px] truncate font-mono"
                              >
                                {val === null || val === undefined ? "NULL" : String(val)}
                              </ToneTableCell>
                            );
                          })}
                        </ToneTableRow>
                      ))}
                    </ToneTableBody>
                  </ToneTable>
                ))}
            </>
          )}
        </ToneCardContent>
      </ToneCard>

      {/* Compute Nodes */}
      <ToneCard>
        <ToneCardHeader>
          <ToneCardTitle className="flex items-center gap-2">
            <Cpu
              className="h-4 w-4 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("devStudio.compute.title")}
          </ToneCardTitle>
          <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {computeNodes.length}
          </span>
        </ToneCardHeader>
        <ToneCardContent>
          {computeNodes.length === 0 ? (
            <ToneEmptyState compact illustration="empty" title={t("devStudio.compute.empty")} />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {computeNodes.map((node) => {
                const max = Math.max(1, node.max_slots || 1);
                const activeSlots = Math.max(0, node.active_slots || 0);
                return (
                  <div
                    key={node.id || node.slug}
                    className="space-y-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <Server
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          {node.name || node.slug}
                        </span>
                      </div>
                      <ToneBadge tone={computeStatusTone(node.status)}>
                        {t(computeStatusLabelKey(node.status))}
                      </ToneBadge>
                    </div>

                    <div className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {node.kind} · {node.runtime_driver}
                    </div>

                    <ToneMeter
                      value={activeSlots}
                      min={0}
                      max={max}
                      size="sm"
                      tone={node.status === "offline" ? "destructive" : "usage"}
                      label={t("devStudio.compute.slots", {
                        active: activeSlots,
                        max: node.max_slots || 0,
                      })}
                      showValue
                      locale={toneLocale}
                    />

                    {node.last_heartbeat_at && (
                      <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("devStudio.compute.heartbeat")}:{" "}
                        {new Date(node.last_heartbeat_at).toLocaleString(
                          toneLocale === "zh" ? "zh-CN" : "en-US",
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </ToneCardContent>
      </ToneCard>

      {/* Register Read-Only ERP Dialog */}
      <ToneDialog
        open={erpDialogOpen}
        onClose={() => {
          if (!creatingErp) setErpDialogOpen(false);
        }}
        closeDisabled={creatingErp}
        title={t("devStudio.erp.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingErp}
              onClick={() => setErpDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingErp}
              onClick={() => void handleCreateErp()}
            >
              {t("devStudio.erp.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {erpDialogError && <ToneAlert tone="destructive">{erpDialogError}</ToneAlert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="erp-slug" label={t("devStudio.erp.dialog.slug")} required>
              <ToneInput
                id="erp-slug"
                value={erpSlug}
                onChange={(e) => setErpSlug(e.target.value)}
                onKeyDown={handleErpDialogKeyDown}
                placeholder={t("devStudio.erp.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="erp-driver" label={t("devStudio.erp.dialog.driver")}>
              <ToneSelect
                id="erp-driver"
                value={erpDriver}
                onValueChange={(v) => setErpDriver(v as ERPDriver)}
                options={erpDriverOptions}
                aria-label={t("devStudio.erp.dialog.driver")}
              />
            </ToneField>
          </div>
          <ToneField controlId="erp-dsn" label={t("devStudio.erp.dialog.dsn")} required>
            <ToneInput
              id="erp-dsn"
              type="password"
              togglePassword
              value={erpDsn}
              onChange={(e) => setErpDsn(e.target.value)}
              onKeyDown={handleErpDialogKeyDown}
              placeholder={t("devStudio.erp.dialog.dsnPlaceholder")}
              className="font-mono"
            />
          </ToneField>
          <ToneField controlId="erp-tables" label={t("devStudio.erp.dialog.tables")} required>
            <ToneInput
              id="erp-tables"
              value={erpTables}
              onChange={(e) => setErpTables(e.target.value)}
              onKeyDown={handleErpDialogKeyDown}
              placeholder={t("devStudio.erp.dialog.tablesPlaceholder")}
              className="font-mono"
            />
          </ToneField>
          <ToneCollapsible
            trigger={
              <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                {t("devStudio.erp.safetyLimits", {
                  rows: erpRowLimit || 200,
                  timeout: erpTimeoutMs || 5000,
                })}
              </span>
            }
          >
            <div className="grid gap-4 pt-1 sm:grid-cols-2">
              <ToneField controlId="erp-row-limit" label={t("devStudio.erp.dialog.rowLimit")}>
                <ToneNumberField
                  id="erp-row-limit"
                  size="sm"
                  layout="stacked"
                  min={1}
                  max={10000}
                  step={50}
                  value={erpRowLimit.trim() ? Number(erpRowLimit) : null}
                  onValueChange={(val) => setErpRowLimit(val === null ? "" : String(val))}
                  locale={toneLocale}
                />
              </ToneField>
              <ToneField controlId="erp-timeout" label={t("devStudio.erp.dialog.timeoutMs")}>
                <ToneNumberField
                  id="erp-timeout"
                  size="sm"
                  layout="stacked"
                  min={500}
                  max={60000}
                  step={500}
                  value={erpTimeoutMs.trim() ? Number(erpTimeoutMs) : null}
                  onValueChange={(val) => setErpTimeoutMs(val === null ? "" : String(val))}
                  suffix="ms"
                  locale={toneLocale}
                />
              </ToneField>
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>
    </div>
  );
}
