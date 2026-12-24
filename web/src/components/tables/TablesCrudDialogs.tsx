import { useRef } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneLabel } from "@/components/ui/label";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { deriveIdentifierFromName, shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import type { TableSummary } from "@/types";

import type { TableRecordsAndBatchesSlice } from "./useTableRecordsAndBatches";
import type { TableSchemaMutationsSlice } from "./useTableSchemaMutations";
import type { TablesSpaceAndViewsSlice } from "./useTablesSpaceAndViews";

export interface TablesCrudDialogsProps {
  sm: TableSchemaMutationsSlice;
  sv: TablesSpaceAndViewsSlice;
  rc: TableRecordsAndBatchesSlice;
  selectedCount: number;
  tableDetail: TableSummary | null;
}

export function TablesCrudDialogs({
  sm,
  sv,
  rc,
  selectedCount,
  tableDetail,
}: TablesCrudDialogsProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const imeComposingRef = useRef(false);
  const imeLastEndAtRef = useRef(0);

  return (
    <>
      <ToneDialog
        open={sm.createTableOpen}
        onClose={() => {
          if (!sm.creatingTable) sm.setCreateTableOpen(false);
        }}
        closeDisabled={sm.creatingTable}
        title={t("tables.createTableTitle")}
        maxWidth="md"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={sm.creatingTable}
              onClick={() => sm.setCreateTableOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={sm.creatingTable}
              onClick={() => void sm.handleCreateTable()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {sm.createTableErr && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "创建业务表失败" : "Failed to create table"}
              dismissible
              onDismiss={() => sm.setCreateTableErr(null)}
            >
              {sm.createTableErr}
            </ToneAlert>
          )}
          <div className="space-y-3">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="new-table-name" required>
                {t("tables.tableName")}
              </ToneLabel>
              <ToneInput
                id="new-table-name"
                value={sm.newTableName}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeLastEndAtRef.current = Date.now();
                }}
                onChange={(e) => {
                  sm.setNewTableName(e.target.value);
                  sm.setCreateTableErr(null);
                }}
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229 ||
                    shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                  ) {
                    return;
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void sm.handleCreateTable();
                  }
                }}
                placeholder={t("tables.tableNamePlaceholder")}
              />
            </div>
            <ToneL2Disclosure
              label={t("l2.advancedIdentifier")}
              count={sm.newTableSlug.trim() ? 1 : undefined}
              open={Boolean(sm.createTableErr && sm.newTableSlug.trim()) || undefined}
              locale={toneLocale}
            >
              <div className="space-y-1.5">
                <ToneLabel htmlFor="new-table-slug" optionalLabel={t("common.optional")}>
                  {t("tables.tableSlug")}
                </ToneLabel>
                <ToneInput
                  id="new-table-slug"
                  value={sm.newTableSlug}
                  onCompositionStart={() => {
                    imeComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    imeComposingRef.current = false;
                    imeLastEndAtRef.current = Date.now();
                  }}
                  onChange={(e) => {
                    sm.setNewTableSlug(e.target.value);
                    sm.setCreateTableErr(null);
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.nativeEvent.isComposing ||
                      e.keyCode === 229 ||
                      shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                    ) {
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void sm.handleCreateTable();
                    }
                  }}
                  placeholder={
                    deriveIdentifierFromName(sm.newTableName, "slug") ||
                    td("tables.ext.tableSlugAutoHint")
                  }
                  className="font-mono"
                />
              </div>
            </ToneL2Disclosure>
          </div>
          <div className="space-y-1.5">
            <ToneLabel htmlFor="new-table-desc" optionalLabel={t("common.optional")}>
              {t("tables.tableDesc")}
            </ToneLabel>
            <ToneInput
              id="new-table-desc"
              value={sm.newTableDesc}
              onCompositionStart={() => {
                imeComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                imeComposingRef.current = false;
                imeLastEndAtRef.current = Date.now();
              }}
              onChange={(e) => sm.setNewTableDesc(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229 ||
                  shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                ) {
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  void sm.handleCreateTable();
                }
              }}
              placeholder={t("tables.tableDescPlaceholder")}
            />
          </div>
        </div>
      </ToneDialog>

      <ToneDialog
        open={sm.renameTableOpen}
        onClose={() => {
          if (!sm.renamingTable) sm.setRenameTableOpen(false);
        }}
        closeDisabled={sm.renamingTable}
        title={td("tables.ext.renameTable")}
        maxWidth="sm"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={sm.renamingTable}
              onClick={() => sm.setRenameTableOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={sm.renamingTable}
              disabled={!sm.renameTableDraft.trim()}
              onClick={() => void sm.handleRenameTable()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="rename-table-input" required>
            {t("tables.tableName")}
          </ToneLabel>
          <ToneInput
            id="rename-table-input"
            autoFocus
            value={sm.renameTableDraft}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              imeComposingRef.current = false;
              imeLastEndAtRef.current = Date.now();
            }}
            onChange={(e) => sm.setRenameTableDraft(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
              ) {
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                void sm.handleRenameTable();
              }
            }}
          />
        </div>
      </ToneDialog>

      <ToneDialog
        open={sv.saveViewOpen}
        onClose={() => {
          if (!sv.savingView) sv.setSaveViewOpen(false);
        }}
        closeDisabled={sv.savingView}
        title={td("tables.ext.saveViewTitle")}
        maxWidth="sm"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={sv.savingView}
              onClick={() => sv.setSaveViewOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={sv.savingView}
              disabled={!sv.newViewName.trim()}
              onClick={() => void sv.handleSaveAsNewView()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="save-view-name" required>
            {td("tables.ext.saveView")}
          </ToneLabel>
          <ToneInput
            id="save-view-name"
            autoFocus
            value={sv.newViewName}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              imeComposingRef.current = false;
              imeLastEndAtRef.current = Date.now();
            }}
            onChange={(e) => sv.setNewViewName(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
              ) {
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                void sv.handleSaveAsNewView();
              }
            }}
            placeholder={td("tables.ext.viewNamePlaceholder")}
          />
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={sv.pendingDeleteView !== null}
        onClose={() => {
          if (!sv.deletingView) sv.setPendingDeleteView(null);
        }}
        onConfirm={() => void sv.handleConfirmDeleteView()}
        title={td("tables.ext.deleteView")}
        message={
          sv.pendingDeleteView
            ? td("tables.ext.deleteViewConfirm", { name: sv.pendingDeleteView.name })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={sv.deletingView}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={rc.bulkDeleteOpen}
        onClose={() => {
          if (!rc.bulkDeleting) rc.setBulkDeleteOpen(false);
        }}
        onConfirm={() => void rc.handleBulkDeleteSelected()}
        title={td("tables.ext.bulkDelete")}
        message={td("tables.ext.bulkDeleteConfirm", { count: selectedCount })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={rc.bulkDeleting}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={rc.pendingDeleteRecord !== null}
        onClose={() => {
          if (!rc.deletingDetail) rc.setPendingDeleteRecord(null);
        }}
        onConfirm={() => {
          if (rc.pendingDeleteRecord) void rc.handleDeleteSingleRecord(rc.pendingDeleteRecord);
        }}
        title={td("tables.ext.deleteRow")}
        message={
          rc.pendingDeleteRecord
            ? td("tables.ext.deleteRowConfirm", { num: rc.pendingDeleteRecord.auto_number })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={rc.deletingDetail}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={sm.deleteTableOpen}
        onClose={() => {
          if (!sm.deletingTable) sm.setDeleteTableOpen(false);
        }}
        onConfirm={() => void sm.handleDeleteTable()}
        title={td("tables.ext.deleteTable")}
        message={
          tableDetail ? td("tables.ext.deleteTableConfirm", { name: tableDetail.name }) : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={sm.deletingTable}
        locale={toneLocale}
      />
    </>
  );
}
