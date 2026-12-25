import {
  ArrowRightLeft,
  BookmarkPlus,
  Cpu,
  Download,
  GitCompareArrows,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  Upload,
} from "lucide-react";
import { useMemo } from "react";

import { api } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneTooltip } from "@/components/ui/tooltip";
import { TablesMatrixIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiData } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary, TableSummary } from "@/types";

import {
  DEFAULT_SAMPLE_KIT,
  formatSampleKitLabel,
  triggerUrlDownload,
  type CommittedBatchInfo,
} from "./table-diff-utils";
import { TablesStatusBanners } from "./TablesStatusBanners";
import type { TableAiDiffBatchesSlice } from "./useTableAiDiffBatches";
import type { PendingApprovalNotice } from "./useTableRecordsAndBatches";
import type { TableSchemaMutationsSlice } from "./useTableSchemaMutations";
import type { TablesSpaceAndViewsSlice } from "./useTablesSpaceAndViews";

export interface TablesTopHeaderAndBannersProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  tables: TableSummary[];
  selectedTableId: string;
  tableDetail: TableSummary | null;
  totalRecords: number;
  loadingData: boolean;
  lastCommittedBatch: CommittedBatchInfo | null;
  pendingApprovalNotice?: PendingApprovalNotice | null;
  error: string | null;
  hasNavigateUri: boolean;
  sv: TablesSpaceAndViewsSlice;
  sm: TableSchemaMutationsSlice;
  ai: TableAiDiffBatchesSlice;
  onSelectSpace: (slug: string) => void;
  onRefreshTable: () => void;
  onDismissCommittedBatch: () => void;
  onDismissPendingApproval?: () => void;
  onOpenApproval?: (approvalId?: string) => void;
  onDismissError: () => void;
}

export function TablesTopHeaderAndBanners({
  spaces,
  selectedSpaceSlug,
  tables,
  selectedTableId,
  tableDetail,
  totalRecords,
  loadingData,
  lastCommittedBatch,
  pendingApprovalNotice,
  error,
  hasNavigateUri,
  sv,
  sm,
  ai,
  onSelectSpace,
  onRefreshTable,
  onDismissCommittedBatch,
  onDismissPendingApproval,
  onOpenApproval,
  onDismissError,
}: TablesTopHeaderAndBannersProps) {
  const { toneLocale, t } = useI18n();
  const hasStagedBatch = Boolean(ai.stagedBatch);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name })),
    [spaces],
  );

  const tableTabItems = useMemo<ReadonlyArray<ToneTabItem<string>>>(
    () =>
      tables.map((tb) => ({
        value: tb.id,
        label: tb.name,
        icon: (
          <Table2
            className="h-3.5 w-3.5 shrink-0"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
      })),
    [tables],
  );

  const openCreateTable = () => {
    sm.setCreateTableErr(null);
    sm.setCreateTableOpen(true);
  };

  const tableMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () =>
      selectedTableId
        ? [
            {
              id: "new-table-menu",
              label: t("tables.newTable"),
              icon: (
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
              onSelect: () => {
                sm.setCreateTableErr(null);
                sm.setCreateTableOpen(true);
              },
            },
            {
              id: "rename-table-menu",
              label: t("tables.ext.renameTable"),
              icon: (
                <Pencil
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                sm.setRenameTableDraft(tableDetail?.name ?? "");
                sm.setRenameTableOpen(true);
              },
            },
            ...(hasNavigateUri
              ? [
                  {
                    id: "ask-ai-table",
                    label: t("tables.ext.askAiTableBtn"),
                    icon: (
                      <Cpu
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    onSelect: ai.handleAskAiAboutTable,
                  },
                ]
              : []),
            {
              id: "save-view-menu",
              label: t("tables.ext.saveViewAs"),
              icon: (
                <BookmarkPlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                sv.setNewViewName("");
                sv.setSaveViewOpen(true);
              },
            },
            { type: "separator" },
            {
              id: "import-data",
              label: t("tables.ext.importData"),
              icon: (
                <Upload
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => ai.setImportWizardOpen(true),
            },
            {
              id: "feishu-takeover",
              label: t("tables.takeover.openBtn"),
              icon: (
                <ArrowRightLeft
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => ai.setTakeoverOpen(true),
            },
            {
              id: "export-csv",
              label: t("tables.ext.exportCsv"),
              icon: (
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () =>
                triggerUrlDownload(
                  apiData.getTableCsvExportUrl(selectedTableId),
                  `${tableDetail?.slug || "table"}.csv`,
                ),
            },
            {
              id: "export-xlsx",
              label: t("tables.exportXlsx"),
              icon: (
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () =>
                triggerUrlDownload(
                  api.getTableExportUrl(selectedTableId),
                  `${tableDetail?.slug || "table"}.xlsx`,
                ),
            },
            ...(sv.samples.length > 0
              ? [
                  { type: "separator" as const },
                  {
                    type: "submenu" as const,
                    id: "sample-kits",
                    label: t("tables.ext.sampleKits"),
                    icon: (
                      <PackagePlus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    children: sv.samples.map((kit) => {
                      const kid = kit.kit || kit.slug || kit.id || DEFAULT_SAMPLE_KIT;
                      return {
                        id: `sample-${kid}`,
                        label: kit.name || kid,
                        onSelect: () => void sv.handleInstallSampleKit(kid),
                      };
                    }),
                  },
                ]
              : []),
            { type: "separator" },
            {
              id: "delete-table",
              label: t("tables.ext.deleteTable"),
              destructive: true,
              icon: (
                <Trash2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => sm.setDeleteTableOpen(true),
            },
          ]
        : [],
    [ai, hasNavigateUri, selectedTableId, sm, sv, t, tableDetail?.name, tableDetail?.slug],
  );

  return (
    <>
      <TonePageHeader
        title={tableDetail?.name || t("tables.title")}
        status={
          selectedTableId ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {t("tables.rowsCount", { count: totalRecords })}
            </ToneBadge>
          ) : undefined
        }
        bordered={tables.length <= 1}
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {spaceOptions.length > 1 && (
              <div className="w-28 max-w-full sm:w-36 lg:hidden">
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={selectedSpaceSlug}
                  options={spaceOptions}
                  aria-label={t("tables.selectSpace")}
                  onValueChange={onSelectSpace}
                />
              </div>
            )}

            {selectedTableId && (
              <>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => ai.setAiExtractOpen(true)}
                  aria-label={t("tables.ext.aiExtractBtn")}
                  className="tone-touch-target shrink-0"
                >
                  <Cpu className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  <span className="hidden sm:inline">{t("tables.ext.aiExtractBtn")}</span>
                </ToneButton>

                <ToneButton
                  variant={hasStagedBatch ? "primary" : "secondary"}
                  size="sm"
                  aria-pressed={ai.diffSheetOpen}
                  aria-label={t("tables.aiDiffBtn")}
                  onClick={() => ai.setDiffSheetOpen((prev) => !prev)}
                  className="tone-touch-target shrink-0"
                >
                  <GitCompareArrows
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="hidden sm:inline">{t("tables.aiDiffBtn")}</span>
                  {hasStagedBatch && ai.stagedBatchCount > 0 && (
                    <span className="tone-tabular">({ai.stagedBatchCount})</span>
                  )}
                </ToneButton>

                <ToneDropdownMenu
                  items={tableMenuItems}
                  locale={toneLocale}
                  align="end"
                  trigger={
                    <ToneButton
                      variant="secondary"
                      size="icon-sm"
                      aria-label={t("vault.ext.moreActions")}
                      className="tone-touch-target shrink-0"
                    >
                      <MoreHorizontal
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  }
                />

                <ToneTooltip content={t("common.refresh")}>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    loading={loadingData}
                    aria-label={t("common.refresh")}
                    className="tone-touch-target shrink-0"
                    onClick={onRefreshTable}
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                </ToneTooltip>
              </>
            )}
          </div>
        }
      />

      {tables.length > 1 && (
        <div className="min-w-0 max-w-full border-b border-[var(--tone-border)] pb-1.5">
          <ToneTabs
            size="sm"
            aria-label={t("tables.title")}
            value={selectedTableId}
            onChange={sv.handleSelectTableTab}
            locale={toneLocale}
            items={tableTabItems}
            rootClassName="min-w-0 max-w-full"
          />
        </div>
      )}

      <TablesStatusBanners
        pendingApprovalNotice={pendingApprovalNotice}
        lastCommittedBatch={lastCommittedBatch}
        error={error}
        undoingBatch={ai.undoingBatch}
        onDismissPendingApproval={onDismissPendingApproval}
        onOpenApproval={onOpenApproval}
        onUndoBatch={(batchId) => void ai.handleUndoBatch(batchId)}
        onDismissCommittedBatch={onDismissCommittedBatch}
        onDismissError={onDismissError}
        onRetryError={
          selectedTableId ? onRefreshTable : () => sv.loadTablesForSpace(selectedSpaceSlug)
        }
      />

      {sv.loadingTables ? (
        <div className="space-y-3 py-6">
          <ToneSkeleton className="h-9 w-full" />
          <ToneSkeleton variant="text" lines={6} />
        </div>
      ) : tables.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            illustration={<TablesMatrixIllustration size="md" animated />}
            title={t("tables.emptyTitle")}
            description={t("tables.emptyDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {(sv.samples.length > 0
                  ? sv.samples
                  : [{ id: DEFAULT_SAMPLE_KIT, name: t("tables.installSample") }]
                ).map((kit, idx) => {
                  const kid = kit.kit || kit.slug || kit.id || DEFAULT_SAMPLE_KIT;
                  return (
                    <ToneButton
                      key={kid}
                      variant={idx === 0 ? "primary" : "secondary"}
                      size="sm"
                      loading={sv.installingSampleKit === kid}
                      disabled={Boolean(sv.installingSampleKit)}
                      onClick={() => void sv.handleInstallSampleKit(kid)}
                    >
                      <PackagePlus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="max-w-[200px] truncate">
                        {sv.installingSampleKit === kid
                          ? t("tables.installingSample")
                          : sv.samples.length <= 1
                            ? t("tables.ext.installSampleShort")
                            : formatSampleKitLabel(
                                kit.name,
                                toneLocale === "zh",
                                t("tables.ext.installSampleShort"),
                              )}
                      </span>
                    </ToneButton>
                  );
                })}
                <ToneButton variant="secondary" size="sm" onClick={openCreateTable}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newTable")}
                </ToneButton>
                <ToneButton variant="secondary" size="sm" onClick={() => ai.setTakeoverOpen(true)}>
                  <ArrowRightLeft
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.takeover.openBtn")}
                </ToneButton>
              </div>
            }
          />
        </div>
      ) : null}
    </>
  );
}
