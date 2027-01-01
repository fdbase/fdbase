/**
 * tableFeishuActions.ts — Feishu Bitable runtime actions extracted from `TablesView`:
 * - `handleTriggerTableButton`: POST /records/{rid}/button/{field_key}
 * - `handleAiFillCell`: POST /records/{rid}/ai-fill/{field_key}
 * - `handleBatchAiFill`: POST /ai-fill/{field_key} (up to 50 visible records)
 * - `handleAddChildRecord`: POST /records with `parent_record_id`
 * - `handleClearParent`: PATCH /records/{rid} with `clear_parent: true`
 */
import { Clipboard } from "nsh";
import { ApiError, apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { TableField, TableRecord, TableSchema } from "../../lib/types";
import { animateLayout } from "../../ui";
import { type ExtendedFieldMeta, sanitizePartialRecordPatch } from "./tableContract";
import type { PatchRecordSafelyFn, SignalRW } from "./tableRowDrawerActions";

export interface TableFeishuActionsDeps {
  activeTable: () => TableSchema | null;
  visibleRecords: () => TableRecord[];
  records: SignalRW<TableRecord[]>;
  recordsTotal: SignalRW<number>;
  drawerRecord: SignalRW<TableRecord | null>;
  onRecordsCached: (spaceId: string, tableId: string, records: TableRecord[], total: number) => void;
}

export function createTableFeishuActions(deps: TableFeishuActionsDeps) {
  const zh = () => resolvedLocale() === "zh-CN";

  const applyUpdatedRecords = (tableId: string, updatedList: readonly TableRecord[]) => {
    if (updatedList.length === 0) return;
    const byId = new Map(updatedList.map((r) => [r.id, r]));
    deps.records.update((list) => list.map((r) => byId.get(r.id) ?? r));
    const curDrawer = deps.drawerRecord();
    if (curDrawer && byId.has(curDrawer.id)) {
      deps.drawerRecord.set(byId.get(curDrawer.id)!);
    }
    deps.onRecordsCached(activeSpaceId(), tableId, deps.records(), deps.recordsTotal());
  };

  const handleTriggerTableButton = async (rec: TableRecord, field: TableField) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    try {
      const res = await apiClient.triggerTableButton(tbl.id, rec.id, field.key);
      if (res.record) applyUpdatedRecords(tbl.id, [res.record]);
      if (res.resolved_url) {
        await Clipboard.writeText(res.resolved_url).catch(() => {});
        pushToast({
          title: zh()
            ? `已解析链接并复制：${res.resolved_url}`
            : `Resolved URL copied: ${res.resolved_url}`,
          severity: "success",
        });
        return;
      }
      pushToast({
        title:
          res.message ||
          (res.run_id
            ? zh() ? `已触发运行 (${res.run_id.slice(0, 8)})` : `Triggered run (${res.run_id.slice(0, 8)})`
            : zh() ? `按钮「${field.name}」执行完成` : `Button "${field.name}" executed`),
        severity: res.ok ? "success" : "danger",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "按钮执行失败" : "Button action failed",
        severity: "danger",
      });
    }
  };

  const handleAiFillCell = async (rec: TableRecord, field: TableField) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    try {
      const res = await apiClient.aiFillTableRecord(tbl.id, rec.id, field.key);
      if (res.record) applyUpdatedRecords(tbl.id, [res.record]);
      pushToast({
        title: zh() ? `AI 已填充「${field.name}」` : `AI filled "${field.name}"`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "AI 填充失败" : "AI Fill failed",
        severity: "danger",
      });
    }
  };

  const handleBatchAiFill = async (field: TableField) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const ids = deps.visibleRecords().slice(0, 50).map((r) => r.id);
    if (ids.length === 0) return;
    try {
      const res = await apiClient.batchAiFillTableRecords(tbl.id, field.key, ids);
      applyUpdatedRecords(tbl.id, res.updated ?? []);
      const okCount = res.updated?.length ?? 0;
      const failCount = res.failed?.length ?? 0;
      pushToast({
        title: zh()
          ? `批量 AI 填充完成：成功 ${okCount} 条${failCount > 0 ? `，失败 ${failCount} 条` : ""}`
          : `Batch AI Fill: ${okCount} updated${failCount > 0 ? `, ${failCount} failed` : ""}`,
        severity: failCount > 0 ? "neutral" : "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "批量 AI 填充失败" : "Batch AI Fill failed",
        severity: "danger",
      });
    }
  };

  const handleAddChildRecord = async (parentRecord: TableRecord) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const primaryField = tbl.fields.find((f) => f.type === "text") ?? tbl.fields[0];
    const cells: Record<string, unknown> = primaryField
      ? { [primaryField.key]: zh() ? "新建子记录" : "New child record" }
      : {};
    try {
      const created = await apiClient.createTableRecord(tbl.id, {
        data: cells,
        body_markdown: "",
        parent_record_id: parentRecord.id,
      });
      animateLayout(150);
      deps.records.update((list) => [...list, created]);
      deps.recordsTotal.update((n) => n + 1);
      deps.onRecordsCached(activeSpaceId(), tbl.id, deps.records(), deps.recordsTotal());
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "添加子记录失败" : "Failed to add child record",
        severity: "danger",
      });
    }
  };

  const handleClearParent = async (record: TableRecord) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    try {
      const updated = await apiClient.updateTableRecord(tbl.id, record.id, {
        data: {},
        clear_parent: true,
        ...(typeof record.version === "number" ? { expected_version: record.version } : {}),
      });
      applyUpdatedRecords(tbl.id, [updated]);
      pushToast({
        title: zh() ? "已移出父子层级" : "Moved to top level",
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "移出层级失败" : "Failed to clear parent",
        severity: "danger",
      });
    }
  };

  return {
    handleTriggerTableButton,
    handleAiFillCell,
    handleBatchAiFill,
    handleAddChildRecord,
    handleClearParent,
  };
}

export interface TableRecordPatcherDeps {
  tables: () => TableSchema[];
  activeTable: () => TableSchema | null;
  activeTableId: () => string | null;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  records: SignalRW<TableRecord[]>;
  drawerRecord: SignalRW<TableRecord | null>;
  drawerDraftCells: SignalRW<TableRecord["cells"]>;
  onRecordsCached: (spaceId: string, tableId: string, records: TableRecord[]) => void;
  reloadTable: (tableId: string) => Promise<void>;
}

export function createTableRecordPatcher(deps: TableRecordPatcherDeps): PatchRecordSafelyFn {
  const zh = () => resolvedLocale() === "zh-CN";
  const recordPatchSeq = new Map<string, number>();

  return async (tableId, recordId, payload, rollbackSnapshot) => {
    const seq = (recordPatchSeq.get(recordId) ?? 0) + 1;
    recordPatchSeq.set(recordId, seq);

    const targetTable = deps.tables().find((tb) => tb.id === tableId) ?? deps.activeTable();
    const sanitizedPayload = {
      ...payload,
      cells: sanitizePartialRecordPatch(
        payload.cells,
        targetTable?.fields ?? [],
        tableId === deps.activeTableId() ? deps.fieldMetaByKey() : undefined,
      ),
    };

    try {
      const updated = await apiClient.updateTableRecord(tableId, recordId, sanitizedPayload);
      if (recordPatchSeq.get(recordId) !== seq) return updated;
      if (deps.activeTableId() === tableId) {
        deps.records.update((list) => list.map((r) => (r.id === updated.id ? updated : r)));
        deps.onRecordsCached(activeSpaceId(), tableId, deps.records());
      }
      if (deps.drawerRecord()?.id === updated.id) {
        deps.drawerRecord.set(updated);
      }
      return updated;
    } catch (err) {
      if (recordPatchSeq.get(recordId) === seq && rollbackSnapshot && deps.activeTableId() === tableId) {
        deps.records.update((list) =>
          list.map((r) => (r.id === rollbackSnapshot.id ? rollbackSnapshot : r)),
        );
        if (deps.drawerRecord()?.id === rollbackSnapshot.id) {
          deps.drawerRecord.set(rollbackSnapshot);
          deps.drawerDraftCells.set({ ...rollbackSnapshot.cells });
        }
      }
      const isConflict = err instanceof ApiError && err.status === 409;
      pushToast({
        title: isConflict
          ? zh()
            ? "记录已被其他人更新（版本冲突），已刷新最新数据"
            : "Record was modified elsewhere (version conflict); refreshed latest"
          : err instanceof Error
            ? err.message
            : t("common.updateFailed"),
        severity: "danger",
      });
      if (isConflict && deps.activeTableId() === tableId) {
        void deps.reloadTable(tableId);
      }
      return null;
    }
  };
}
