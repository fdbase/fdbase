/**
 * W25 / W26 live `fdb-embed` hydration extracted from `PageEditorCanvas`.
 * Pure builders (`buildEmbedTableData`, `buildEmbedFileData`) are unit-tested; `hydratePageEmbeds`
 * registers a single reactive effect that lazily fills the table / file caches.
 */
import { effect } from "nsh";
import { apiClient } from "../../lib/api";
import type { EmbedFileData, EmbedTableData } from "../workspace/editor/EmbedNodeView";
import type { ParsedFdbEmbedBlock } from "../workspace/editor/editorHelpers";
import { formatEmbedCellValue } from "./pagesEditorHelpers";

type TableSchema = Awaited<ReturnType<typeof apiClient.getTable>>;
type TableRecords = Awaited<ReturnType<typeof apiClient.listTableRecords>>;
type KbNodeDetail = Awaited<ReturnType<typeof apiClient.getKbNode>>;

/** Minimal structural view of an NSH signal holding a keyed cache. */
export interface CacheSignal<T> {
  (): Record<string, T>;
  update: (fn: (prev: Record<string, T>) => Record<string, T>) => void;
}

export function buildEmbedTableData(
  schema: TableSchema,
  recRes: TableRecords,
  requestedView: string | undefined,
): EmbedTableData {
  const boolKey = schema.fields.find((f) => f.type === "boolean")?.key;
  const titleKey = schema.fields[0]?.key ?? "title";
  return {
    title: schema.name,
    activeViewId: requestedView ?? schema.views?.[0]?.id ?? "grid",
    views:
      schema.views && schema.views.length > 0
        ? schema.views.map((v) => ({ id: v.id, name: v.name, type: v.viewMode }))
        : [{ id: "grid", name: "Grid", type: "grid" }],
    columns: schema.fields
      .filter((f) => f.key !== titleKey)
      .slice(0, 3)
      .map((f) => ({
        key: f.key,
        name: f.name,
        fieldType:
          f.type === "number"
            ? "number"
            : f.type === "select"
              ? "select"
              : f.type === "boolean"
                ? "checkbox"
                : f.type === "date"
                  ? "date"
                  : "text",
      })),
    rows: recRes.records.map((rec) => {
      const cells = rec.cells ?? {};
      const rawTitle = cells[titleKey] ?? cells.title ?? cells.name ?? rec.id;
      return {
        id: rec.id,
        title: String(rawTitle ?? rec.id),
        checked: boolKey ? Boolean(cells[boolKey]) : false,
        cells: Object.fromEntries(
          Object.entries(cells).map(([k, v]) => [k, formatEmbedCellValue(v)]),
        ),
      };
    }),
  };
}

export function buildEmbedFileData(node: KbNodeDetail): EmbedFileData {
  const excerpt = (node.content_markdown ?? "").trim().slice(0, 280);
  return {
    name: node.title,
    mimeType: node.mime_type ?? undefined,
    sizeBytes: node.size_bytes ?? undefined,
    previewUrl: apiClient.getKbDownloadUrl(node.id),
    previewText: excerpt || undefined,
    updatedAt: node.updated_at,
  };
}

function isForbidden(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "status" in err &&
      (err as { status?: number }).status === 403,
  );
}

export interface HydratePageEmbedsOptions {
  getBlocks: () => ParsedFdbEmbedBlock[];
  tableCache: CacheSignal<EmbedTableData>;
  fileCache: CacheSignal<EmbedFileData>;
  authFailed: CacheSignal<boolean>;
  isDisposed: () => boolean;
}

/** Hydrate live table & file data for W25/W26 `fdb-embed` cards (registers one reactive effect). */
export function hydratePageEmbeds(opts: HydratePageEmbedsOptions): void {
  effect(() => {
    const blocks = opts.getBlocks();
    const tableCache = opts.tableCache();
    const fileCache = opts.fileCache();
    for (const block of blocks) {
      if (!block.id) continue;
      if (block.kind === "table" && !tableCache[block.id]) {
        const tableId = block.id;
        void Promise.all([
          apiClient.getTable(tableId),
          apiClient.listTableRecords(tableId, { limit: 25 }),
        ])
          .then(([schema, recRes]) => {
            if (opts.isDisposed()) return;
            const data = buildEmbedTableData(schema, recRes, block.view);
            opts.tableCache.update((prev) => ({ ...prev, [tableId]: data }));
          })
          .catch((err) => {
            if (isForbidden(err)) {
              opts.authFailed.update((prev) => ({ ...prev, [`table:${tableId}`]: true }));
            }
          });
      } else if (block.kind === "file" && !fileCache[block.id]) {
        const fileId = block.id;
        void apiClient
          .getKbNode(fileId)
          .then((node) => {
            if (opts.isDisposed()) return;
            const data = buildEmbedFileData(node);
            opts.fileCache.update((prev) => ({ ...prev, [fileId]: data }));
          })
          .catch((err) => {
            if (isForbidden(err)) {
              opts.authFailed.update((prev) => ({ ...prev, [`file:${fileId}`]: true }));
            }
          });
      }
    }
  });
}
