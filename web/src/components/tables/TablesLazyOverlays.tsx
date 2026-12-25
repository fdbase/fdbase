import { Suspense, lazy, useMemo, type Dispatch, type SetStateAction } from "react";

import type { ToneSelectOption } from "@/components/ui/select";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { TableField, TableRecord, TableSummary } from "@/types";

import type { CommittedBatchInfo } from "./table-diff-utils";
import type { StagedBatchWithMeta } from "./TablesDiffSheet";
import type { TableAiColumnFillSlice } from "./useTableAiColumnFill";
import type { TableAiDiffBatchesSlice } from "./useTableAiDiffBatches";
import type { TableRecordsAndBatchesSlice } from "./useTableRecordsAndBatches";
import type { TableSchemaMutationsSlice } from "./useTableSchemaMutations";

const TablesDiffSheet = lazy(() =>
  import("./TablesDiffSheet").then((m) => ({ default: m.TablesDiffSheet })),
);
const TablesAiExtractSheet = lazy(() =>
  import("./TablesAiExtractSheet").then((m) => ({ default: m.TablesAiExtractSheet })),
);
const TablesRecordDrawer = lazy(() =>
  import("./TablesRecordDrawer").then((m) => ({ default: m.TablesRecordDrawer })),
);
const TableImportWizardModal = lazy(() =>
  import("./TableImportWizardModal").then((m) => ({ default: m.TableImportWizardModal })),
);
const TableFieldModal = lazy(() =>
  import("./TablesModals").then((m) => ({ default: m.TableFieldModal })),
);
const DeleteFieldImpactModal = lazy(() =>
  import("./TablesModals").then((m) => ({ default: m.DeleteFieldImpactModal })),
);
const SourceBboxViewer = lazy(() =>
  import("../SourceBboxViewer").then((m) => ({ default: m.SourceBboxViewer })),
);
const FeishuTakeoverWizard = lazy(() =>
  import("./FeishuTakeoverWizard").then((m) => ({ default: m.FeishuTakeoverWizard })),
);

export interface TablesLazyOverlaysProps {
  selectedSpaceSlug: string;
  selectedTableId: string;
  currentUserId?: string;
  initialRecordId?: string;
  tables: TableSummary[];
  tableDetail: TableSummary | null;
  orderedFields: TableField[];
  fieldMap: Map<string, TableField>;
  displayRecords: TableRecord[];
  pendingBatches: StagedBatchWithMeta[];
  setPendingBatches: Dispatch<SetStateAction<StagedBatchWithMeta[]>>;
  setSelectedBatchId: Dispatch<SetStateAction<string | null>>;
  lastCommittedBatch: CommittedBatchInfo | null;
  setLastCommittedBatch: Dispatch<SetStateAction<CommittedBatchInfo | null>>;
  loadSelectedTableData: (tableId: string, opts?: { recordsOnly?: boolean }) => void;
  onOpenSourceFile: (spaceSlug: string, relPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  ai: TableAiDiffBatchesSlice;
  aiFill?: TableAiColumnFillSlice;
  rc: TableRecordsAndBatchesSlice;
  sm: TableSchemaMutationsSlice;
  onTakeoverCompleted?: (spaceSlug: string) => void;
}

export function TablesLazyOverlays({
  selectedSpaceSlug,
  selectedTableId,
  currentUserId,
  initialRecordId,
  tables,
  tableDetail,
  orderedFields,
  fieldMap,
  displayRecords,
  pendingBatches,
  setPendingBatches,
  setSelectedBatchId,
  lastCommittedBatch,
  setLastCommittedBatch,
  loadSelectedTableData,
  onOpenSourceFile,
  onNavigateUri,
  ai,
  aiFill,
  rc,
  sm,
  onTakeoverCompleted,
}: TablesLazyOverlaysProps) {
  const { t } = useI18n();

  const fieldTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "text", label: t("tables.fieldType.text") },
      { value: "long_text", label: t("tables.ext.fieldType.long_text") },
      { value: "number", label: t("tables.fieldType.number") },
      { value: "currency", label: t("tables.fieldType.currency") },
      { value: "percent", label: t("tables.fieldType.percent") },
      { value: "single_select", label: t("tables.fieldType.select") },
      { value: "multi_select", label: t("tables.ext.fieldType.multi_select") },
      { value: "checkbox", label: t("tables.fieldType.checkbox") },
      { value: "date", label: t("tables.fieldType.date") },
      { value: "datetime", label: t("tables.ext.fieldType.datetime") },
      { value: "url", label: t("tables.ext.fieldType.url") },
      { value: "email", label: t("tables.ext.fieldType.email") },
      { value: "link", label: t("tables.ext.fieldType.link") },
      { value: "lookup", label: t("tables.ext.fieldType.lookup") },
      { value: "rollup", label: t("tables.ext.fieldType.rollup") },
      { value: "formula", label: t("tables.fieldType.formula") },
    ],
    [t],
  );

  const resolvedTableName = tableDetail?.name || t("tables.title");

  return (
    <>
      {ai.aiExtractOpen && selectedTableId && (
        <Suspense fallback={null}>
          <TablesAiExtractSheet
            open={ai.aiExtractOpen}
            spaceSlug={selectedSpaceSlug}
            tableId={selectedTableId}
            tableName={resolvedTableName}
            fields={orderedFields}
            onClose={() => ai.setAiExtractOpen(false)}
            onProposalCreated={(proposal) => {
              setPendingBatches((prev) => [
                proposal,
                ...prev.filter((b) => b.batch_id !== proposal.batch_id),
              ]);
              setSelectedBatchId(proposal.batch_id);
              ai.setAiExtractOpen(false);
              ai.setExceptionOnly(false);
              ai.setDiffSheetOpen(true);
            }}
          />
        </Suspense>
      )}

      {ai.diffSheetOpen && selectedTableId && (
        <Suspense fallback={null}>
          <TablesDiffSheet
            open={ai.diffSheetOpen}
            tableId={selectedTableId}
            onClose={() => {
              ai.setDiffSheetOpen(false);
              ai.setDiffError(null);
            }}
            exceptionOnly={ai.exceptionOnly}
            onChangeExceptionOnly={ai.setExceptionOnly}
            stagedBatch={ai.stagedBatch}
            pendingBatches={pendingBatches}
            onSelectBatch={setSelectedBatchId}
            allDiffRows={ai.normalizedDiffRows}
            visibleDiffRows={ai.visibleDiffRows}
            diffStats={ai.diffStats}
            liveSourceCells={ai.liveSourceCells}
            fieldMap={fieldMap}
            recordNumberMap={ai.recordNumberMap}
            committingBatch={ai.committingBatch}
            lastCommittedBatch={lastCommittedBatch}
            undoingBatch={ai.undoingBatch}
            error={ai.diffError}
            onDismissError={() => ai.setDiffError(null)}
            onOpenAiExtract={() => {
              ai.setDiffSheetOpen(false);
              ai.setAiExtractOpen(true);
            }}
            onDiscardBatch={() => void ai.handleDiscardStagedBatch()}
            onCommitSelected={ai.handleCommitSelectedDiffs}
            onUndoBatch={ai.handleUndoBatch}
            onOpenSourceInspector={ai.openSourceInspector}
          />
        </Suspense>
      )}

      {ai.detailRecord && selectedTableId && (
        <Suspense fallback={null}>
          <TablesRecordDrawer
            open={Boolean(ai.detailRecord)}
            tableId={selectedTableId}
            spaceSlug={selectedSpaceSlug}
            tableName={resolvedTableName}
            record={ai.detailRecord}
            fields={orderedFields}
            saving={rc.savingDetail}
            deleting={rc.deletingDetail}
            duplicating={rc.duplicatingDetail}
            error={ai.detailError}
            hasPrev={ai.detailRecordIdx > 0}
            hasNext={ai.detailRecordIdx >= 0 && ai.detailRecordIdx < displayRecords.length - 1}
            onPrevRecord={() => {
              if (ai.detailRecordIdx > 0) {
                ai.setDetailRecordId(displayRecords[ai.detailRecordIdx - 1]!.id);
              }
            }}
            onNextRecord={() => {
              if (ai.detailRecordIdx >= 0 && ai.detailRecordIdx < displayRecords.length - 1) {
                ai.setDetailRecordId(displayRecords[ai.detailRecordIdx + 1]!.id);
              }
            }}
            onDismissError={() => ai.setDetailError(null)}
            onClose={() => {
              ai.setDetailRecordId(null);
              ai.setDetailError(null);
              if (initialRecordId) ai.setDismissedRecordId(initialRecordId);
            }}
            onSavePatch={rc.handleSaveRecordPatch}
            onDeleteRecord={rc.setPendingDeleteRecord}
            onDuplicateRecord={(rec) => void rc.handleDuplicateRecord(rec)}
            onUndoBatch={ai.handleUndoBatch}
            onRunAiCell={aiFill?.handleRunAiCell}
            aiRunningCells={aiFill?.aiRunningCells}
            onNavigateUri={onNavigateUri}
            onAskAiRecord={
              onNavigateUri
                ? (rec) => {
                    const uri = buildFdbUri({
                      spaceSlug: selectedSpaceSlug,
                      kind: "record",
                      target: selectedTableId,
                      subTarget: rec.id,
                    });
                    const prompt = t("tables.ext.askAiRecordPrompt", { uri });
                    ai.setDetailRecordId(null);
                    onNavigateUri(
                      `fdb://${encodeURIComponent(selectedSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                    );
                  }
                : undefined
            }
            onOpenCollabRecord={(rec) => {
              const uri = buildFdbUri({
                spaceSlug: selectedSpaceSlug,
                kind: "record",
                target: selectedTableId,
                subTarget: rec.id,
              });
              shellPluginRegistry.openResourceDrawer({
                spaceSlug: selectedSpaceSlug,
                uri,
                title: `${resolvedTableName} #${rec.auto_number}`,
                currentUserId,
                onNavigateUri,
              });
            }}
            onOpenSourceInspector={ai.openSourceInspector}
          />
        </Suspense>
      )}

      {ai.sourceTarget && (
        <Suspense fallback={null}>
          <SourceBboxViewer
            open={Boolean(ai.sourceTarget)}
            target={ai.sourceTarget}
            onClose={() => ai.setSourceTarget(null)}
            onOpenFullFile={onOpenSourceFile}
            onNavigateUri={onNavigateUri}
          />
        </Suspense>
      )}

      {sm.fieldModalOpen && (
        <Suspense fallback={null}>
          <TableFieldModal
            open={sm.fieldModalOpen}
            tableId={selectedTableId}
            fields={orderedFields}
            tables={tables}
            editingField={sm.editingField}
            fieldTypeOptions={fieldTypeOptions}
            submitting={sm.savingField}
            error={sm.fieldModalErr}
            onClose={() => {
              sm.setFieldModalOpen(false);
              sm.setEditingField(null);
            }}
            onSubmitCreate={sm.handleCreateField}
            onSubmitEdit={sm.handleUpdateField}
            onToggleFieldIndex={sm.handleToggleFieldIndex}
          />
        </Suspense>
      )}

      {sm.pendingDeleteField && (
        <Suspense fallback={null}>
          <DeleteFieldImpactModal
            open={sm.pendingDeleteField !== null}
            tableId={selectedTableId}
            field={sm.pendingDeleteField}
            deleting={sm.deletingField}
            onClose={() => sm.setPendingDeleteField(null)}
            onConfirmDelete={sm.handleConfirmDeleteField}
          />
        </Suspense>
      )}

      {ai.importWizardOpen && selectedTableId && (
        <Suspense fallback={null}>
          <TableImportWizardModal
            open={ai.importWizardOpen}
            tableId={selectedTableId}
            tableName={tableDetail?.name}
            fields={orderedFields}
            onClose={() => ai.setImportWizardOpen(false)}
            onImported={(res) => {
              if (res.batchId) {
                setLastCommittedBatch({
                  batchId: res.batchId,
                  count: res.inserted + res.updated,
                });
              }
              loadSelectedTableData(selectedTableId);
            }}
            onUndoBatch={ai.handleUndoBatch}
          />
        </Suspense>
      )}
      {ai.takeoverOpen && (
        <Suspense fallback={null}>
          <FeishuTakeoverWizard
            open={ai.takeoverOpen}
            spaceSlug={selectedSpaceSlug}
            tableId={selectedTableId}
            tableName={tableDetail?.name}
            onClose={() => ai.setTakeoverOpen(false)}
            onCompleted={() => {
              if (selectedTableId) {
                loadSelectedTableData(selectedTableId);
              } else if (selectedSpaceSlug) {
                onTakeoverCompleted?.(selectedSpaceSlug);
              }
            }}
          />
        </Suspense>
      )}
    </>
  );
}
