/**
 * TablesView — Modular `core.tables` 7-View Data Workbench
 * (Grid / Kanban / Gallery / Calendar / Gantt / Form / BI Dashboard) with Row-as-Page 3-Mode Viewer.
 *
 * State, derived projections, action controller, workspace body, overlays, and view renderers
 * live in cohesive modules under `./tables/`.
 */
import { cleanup, type JSX, View } from "nsh";
import { resolvedLocale, t } from "../lib/i18n";
import { activeSpaceId } from "../lib/store";
import { ToneEmpty } from "../ui";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { createTableCanvasController } from "./tables/tableCanvasController";
import { TableDialogsOverlay, TableRowPageOverlay } from "./tables/TableCanvasOverlays";
import { createTableCanvasState } from "./tables/tableCanvasState";
import { createTableDerivedState } from "./tables/tableDerivedState";
import { restoreAllHiddenColumns, toggleColumnVisibility } from "./tables/tableGridHelpers";
import { TableHeaderBar } from "./tables/TableHeaderBar";
import { TablesSidebar } from "./tables/TablesSidebar";
import { TableWorkspaceBody } from "./tables/TableWorkspaceBody";

export interface TableCanvasProps {
  hideSidebar?: boolean;
  tableId?: string | null;
  onSelectTableId?: (tableId: string) => void;
  nodeMeta?: PageChromeMeta | null;
  externalBreadcrumbs?: ChromeBreadcrumb[] | null;
  onExternalBreadcrumbPress?: (id: string) => void;
  /** Fires whenever icon, cover, cover position, or pin state changes. */
  onUpdateNodeMeta?: (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => void;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onDuplicateTable?: () => void;
  onDeleteTable?: () => void;
}

export function TableCanvas(props: TableCanvasProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const state = createTableCanvasState();

  cleanup(() => {
    state.rowEditorSession.dispose();
  });

  const derived = createTableDerivedState(state, {
    getNodeMeta: () => props.nodeMeta,
    getExternalBreadcrumbs: () => props.externalBreadcrumbs,
  });

  const ctrl = createTableCanvasController(state, derived, {
    getTableId: () => props.tableId ?? null,
    getHideSidebar: () => Boolean(props.hideSidebar),
    getOnSelectTableId: () => props.onSelectTableId,
    getOnUpdateNodeMeta: () => props.onUpdateNodeMeta,
  });

  const openCreateTableDialog = () => {
    state.createTableName.set("");
    state.createTableError.set(null);
    state.createTableOpen.set(true);
  };

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="tables-view">
      <TablesSidebar
        hideSidebar={props.hideSidebar}
        tables={state.tables}
        activeTableId={state.activeTableId}
        onSelectTable={ctrl.selectTable}
        onCreateTable={openCreateTableDialog}
      />

      {/* Main Table Workspace */}
      <View class="relative flex-1 flex-col overflow-hidden bg-background">
        <If
          when={Boolean(derived.activeTable())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("tables.emptyCanvas")}
                actionLabel={t("tables.newTable")}
                onAction={openCreateTableDialog}
              />
            </View>
          }
        >
          <WorkspacePageChrome
            breadcrumbs={derived.tableBreadcrumbs()}
            breadcrumbsTestID="tables-breadcrumbs"
            canNavigateBack={props.canNavigateBack}
            canNavigateForward={props.canNavigateForward}
            onNavigateBack={props.onNavigateBack}
            onNavigateForward={props.onNavigateForward}
            contentMaxWidthClass="w-full"
            headerPaddingClass="px-6"
            headerInsetClass="pl-0"
            icon={derived.effectiveIcon()}
            coverUrl={derived.effectiveCoverUrl()}
            coverPosition={derived.effectiveCoverPosition()}
            isPinned={derived.effectiveIsPinned()}
            updatedAt={props.nodeMeta?.updatedAt ?? derived.activeTable()?.updated_at ?? null}
            shareUri={
              props.nodeMeta?.shareUri ??
              (derived.activeTable()
                ? `fdb://${activeSpaceId()}/table/${derived.activeTable()!.id}`
                : null)
            }
            onBreadcrumbPress={(id) => {
              props.onExternalBreadcrumbPress?.(id);
            }}
            onChangeIcon={(icon) => ctrl.updateTableChromeMeta({ icon })}
            onChangeCover={(coverUrl, coverPosition) =>
              ctrl.updateTableChromeMeta({
                cover_url: coverUrl,
                ...(coverPosition !== undefined ? { cover_position: coverPosition } : {}),
              })
            }
            onTogglePin={() => ctrl.updateTableChromeMeta({ is_pinned: !derived.effectiveIsPinned() })}
            onDuplicate={props.onDuplicateTable}
            onDelete={() => {
              if (props.onDeleteTable) {
                props.onDeleteTable();
                return;
              }
              const tbl = derived.activeTable();
              if (tbl) state.deleteTableTarget.set(tbl);
            }}
            extraMoreActions={[
              { id: "fields", label: t("tables.fields"), onPress: ctrl.openFieldManager },
              {
                id: "import-csv",
                label: zh() ? "导入 CSV / JSON" : "Import CSV / JSON",
                onPress: () => state.importDialogOpen.set(true),
              },
              {
                id: "export-csv",
                label: zh() ? "导出 CSV" : "Export CSV",
                onPress: () => void ctrl.handleExportTableCsv(),
              },
              { id: "rename", label: t("common.rename"), onPress: ctrl.openRenameTable },
              {
                id: "export",
                label: t("tables.exportObsidian"),
                onPress: () => void ctrl.handleExportTableObsidian(),
              },
            ]}
            headerSlot={
              <TableHeaderBar
                activeTable={derived.activeTable}
                viewMode={state.viewMode}
                savedViews={state.savedViews}
                activeSavedViewId={state.activeSavedViewId}
                filterBarOpen={state.filterBarOpen}
                fieldMetaByKey={state.fieldMetaByKey}
                hiddenColumnKeys={state.hiddenColumnKeys}
                hierarchyEnabled={state.hierarchyEnabled}
                viewLocked={state.viewLocked}
                personalView={() => Boolean(state.viewOwnerUserId())}
                onToggleHierarchy={ctrl.handleToggleHierarchy}
                onToggleViewLock={ctrl.handleToggleViewLock}
                onTogglePersonalView={ctrl.handleTogglePersonalView}
                onViewModeChange={(mode) => state.viewMode.set(mode)}
                onResetToDefaultView={ctrl.handleResetToDefaultView}
                onApplySavedView={ctrl.handleApplySavedView}
                onDeleteSavedView={ctrl.handleDeleteSavedView}
                onOpenSaveView={() => {
                  state.saveViewName.set("");
                  state.saveViewError.set(null);
                  state.saveViewDialogOpen.set(true);
                }}
                onToggleFilterBar={() => state.filterBarOpen.update((v) => !v)}
                onToggleColumn={(key) => {
                  const tbl = derived.activeTable();
                  if (!tbl) return;
                  ctrl.persistHiddenColumns(
                    toggleColumnVisibility(tbl.fields, state.hiddenColumnKeys(), key),
                  );
                }}
                onRestoreAllColumns={() => ctrl.persistHiddenColumns(restoreAllHiddenColumns())}
                onOpenFieldManager={ctrl.openFieldManager}
                onOpenImport={() => state.importDialogOpen.set(true)}
                onExportCsv={ctrl.handleExportTableCsv}
                onExportObsidian={ctrl.handleExportTableObsidian}
                onRequestRename={ctrl.openRenameTable}
                onRequestDelete={() => {
                  const tbl = derived.activeTable();
                  if (tbl) state.deleteTableTarget.set(tbl);
                }}
                onRequestCreateRecord={() => {
                  state.createRecTitle.set("");
                  state.createRecStatus.set("");
                  state.createRecError.set(null);
                  state.createRecOpen.set(true);
                }}
              />
            }
          >
            <TableWorkspaceBody state={state} derived={derived} ctrl={ctrl} />
          </WorkspacePageChrome>
        </If>

        {/* W23: Row-as-Page 3-Mode Open Modal */}
        <TableRowPageOverlay
          state={state}
          derived={derived}
          actions={{
            onModeChange: ctrl.handleRowPageModeChange,
            onPropertyOrderChange: ctrl.persistPropertyOrder,
            onEnsureRelatedRecords: ctrl.ensureRelatedRecords,
            onEnsureFieldOption: ctrl.handleEnsureFieldOption,
            onClose: ctrl.closeRowDrawer,
            onCellChange: ctrl.handleDrawerLiveCellChange,
            onSave: ctrl.handleSaveRowDrawer,
            onDelete: ctrl.handleDeleteDrawerRecord,
            onCopyMarkdown: ctrl.handleCopyObsidianProjection,
            onOpenRelation: ctrl.openRelationLink,
            onTriggerButton: ctrl.handleTriggerTableButton,
            onAiFillCell: ctrl.handleAiFillCell,
          }}
        />
      </View>

      {/* Modular Table Dialogs (Create/Rename/Delete, Field Manager + Palette, Import CSV/JSON) */}
      <TableDialogsOverlay
        state={state}
        derived={derived}
        actions={{
          onConfirmDeleteField: ctrl.handleConfirmDeleteField,
          onConfirmCreateTable: ctrl.handleCreateTable,
          onEditExistingField: ctrl.handleOpenEditField,
          onDeleteExistingField: ctrl.handleDeleteField,
          onConfirmSaveField: ctrl.handleSaveField,
          onConfirmCreateRec: ctrl.handleCreateRecord,
          onConfirmRenameTable: ctrl.handleRenameTable,
          onConfirmSaveView: ctrl.handleConfirmSaveView,
          onConfirmDeleteTable: ctrl.handleDeleteTable,
          onConfirmImportRecords: ctrl.handleBulkImportRecords,
        }}
      />
    </View>
  );
}

export function TablesView(): JSX.Element {
  return <TableCanvas />;
}
