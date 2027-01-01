/**
 * tableExportActions — CSV / Obsidian export, row markdown projection copy,
 * and bulk CSV/JSON import handlers extracted from `TableCanvas`.
 */
import { Clipboard } from "nsh";
import { ApiError, apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { TableRecord, TableSchema } from "../../lib/types";
import { buildRecordMarkdownProjection } from "../workspace/workspaceData";
import {
  type ExtendedFieldMeta,
  recordsToCsv,
  sanitizePartialRecordPatch,
} from "./tableContract";

export interface TableExportDeps {
  activeTable: () => TableSchema | null;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  enrichedRecords: () => TableRecord[];
  drawerRecord: () => TableRecord | null;
  drawerDraftCells: () => TableRecord["cells"];
  getRowMarkdown: () => string;
  setImporting: (importing: boolean) => void;
  reloadRecords: (tableId: string) => Promise<void>;
}

export function createTableExportActions(deps: TableExportDeps) {
  const zh = () => resolvedLocale() === "zh-CN";

  const handleBulkImportRecords = async (rows: Record<string, unknown>[]): Promise<boolean> => {
    const tbl = deps.activeTable();
    if (!tbl || rows.length === 0) return false;
    deps.setImporting(true);
    try {
      const metaMap = deps.fieldMetaByKey();
      const sanitizedRows = rows.map((row) =>
        sanitizePartialRecordPatch(row, tbl.fields, metaMap),
      );
      const res = await apiClient.bulkImportTableRecords(tbl.id, sanitizedRows);
      pushToast({
        title: zh()
          ? `已成功导入 ${res.inserted} 条记录`
          : `Imported ${res.inserted} records`,
        severity: "success",
      });
      await deps.reloadRecords(tbl.id);
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "导入失败" : "Import failed",
        severity: "danger",
      });
      return false;
    } finally {
      deps.setImporting(false);
    }
  };

  const handleExportTableCsv = async () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    try {
      let csv: string;
      try {
        csv = await apiClient.exportTableCsv(tbl.id);
      } catch (apiErr) {
        const isNotFound = apiErr instanceof ApiError && apiErr.status === 404;
        if (!isNotFound) throw apiErr;
        csv = recordsToCsv(tbl, deps.enrichedRecords(), deps.fieldMetaByKey());
      }
      await Clipboard.writeText(csv);
      pushToast({
        title: zh() ? "已复制 CSV 到剪贴板" : "Copied CSV to clipboard",
        description: zh()
          ? `${csv.split(/\r?\n/).length} 行`
          : `${csv.split(/\r?\n/).length} lines`,
        severity: "success",
        timeout: 2400,
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "导出 CSV 失败" : "CSV export failed",
        severity: "danger",
      });
    }
  };

  const handleCopyObsidianProjection = async () => {
    const tbl = deps.activeTable();
    const rec = deps.drawerRecord();
    if (!tbl || !rec) return;
    try {
      let markdown: string;
      try {
        const exported = await apiClient.exportRecordMarkdown(tbl.id, rec.id);
        if (typeof exported?.markdown !== "string") throw new Error(t("tables.mdCopyFailed"));
        markdown = exported.markdown;
      } catch (apiErr) {
        const isNotFound = apiErr instanceof ApiError && apiErr.status === 404;
        if (!isNotFound) throw apiErr;
        markdown = buildRecordMarkdownProjection(tbl, {
          ...rec,
          cells: deps.drawerDraftCells(),
          body_markdown: deps.getRowMarkdown(),
        });
      }
      await Clipboard.writeText(markdown);
      pushToast({
        title: t("tables.mdCopied"),
        description: t("tables.mdLines", { count: markdown.split("\n").length }),
        severity: "success",
        timeout: 2400,
      });
    } catch (err) {
      pushToast({
        title: t("tables.mdCopyFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleExportTableObsidian = async () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    try {
      const bundle = await apiClient.exportTableObsidian(tbl.id);
      const combined = bundle.files
        .map((f) => `<!-- ${f.filename} (${f.source_uri}) -->\n${f.markdown}`)
        .join("\n\n---\n\n");
      await Clipboard.writeText(combined);
      pushToast({
        title: t("tables.exportedObsidian", { count: bundle.files.length }),
        severity: "success",
        timeout: 2600,
      });
    } catch (err) {
      pushToast({
        title: t("tables.exportObsidianFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  return {
    handleBulkImportRecords,
    handleExportTableCsv,
    handleCopyObsidianProjection,
    handleExportTableObsidian,
  };
}
