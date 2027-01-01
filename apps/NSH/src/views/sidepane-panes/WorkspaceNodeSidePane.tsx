/**
 * WorkspaceNodeSidePane — Lightweight Side Pane renderer for `workspace_doc`
 * (Page / File / Memory projection) and `workspace_table` (Table data preview + inline row filter).
 * Reuses `fetchFdbPreviewAsset` and `AssetPreviewPane` with "在工作区中打开" navigation.
 */
import { cleanup, computed, effect, type JSX, signal, View } from "nsh";
import { apiClient } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import { activeSpaceId, navigate } from "../../lib/store";
import { ToneIcon, ToneInput } from "../../ui";
import { fetchFdbPreviewAsset } from "../agent/agentAssetOps";
import {
  AssetPreviewPane,
  type PreviewAssetItem,
  type PreviewTableRow,
} from "../agent/AssetPreviewPane";
import { renderHotMemoryMarkdown } from "../memory/memoryModel";

export type WorkspaceSidePaneKind =
  | "workspace_doc"
  | "workspace_table"
  | "page"
  | "table"
  | "file"
  | "memory";

export interface WorkspaceNodeSidePaneProps {
  kind?: WorkspaceSidePaneKind;
  nodeId?: string | null;
  targetId?: string | null;
  uri?: string | null;
  title?: string | null;
  initialAsset?: PreviewAssetItem | null;
  onOpenInWorkspace?: (asset: PreviewAssetItem) => void;
  testID?: string;
}

interface ResolvedWorkspaceTarget {
  fetchKind: "page" | "table" | "file" | "memory";
  id: string;
  uri: string;
}

function resolveWorkspaceTarget(props: WorkspaceNodeSidePaneProps): ResolvedWorkspaceTarget | null {
  const rawUri = props.uri?.trim() ?? "";
  const uriMatch = /^fdb:\/\/(?:[^/]+\/)?(page|table|file|memory)\/(.+)$/i.exec(rawUri);
  if (uriMatch) {
    const k = uriMatch[1].toLowerCase() as "page" | "table" | "file" | "memory";
    return { fetchKind: k, id: uriMatch[2], uri: rawUri };
  }
  const id = (props.targetId || props.nodeId || "").trim();
  if (!id) return null;
  if (props.kind === "workspace_table" || props.kind === "table") {
    return { fetchKind: "table", id, uri: `fdb://table/${id}` };
  }
  if (props.kind === "file") {
    return { fetchKind: "file", id, uri: `fdb://file/${id}` };
  }
  if (props.kind === "memory") {
    return { fetchKind: "memory", id, uri: `fdb://memory/${id}` };
  }
  return { fetchKind: "page", id, uri: `fdb://page/${id}` };
}

function filterTableRows(rows: readonly PreviewTableRow[], query: string): PreviewTableRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((row) =>
    Object.values(row).some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(q)),
  );
}

export function WorkspaceNodeSidePane(props: WorkspaceNodeSidePaneProps): JSX.Element {
  const fetchedAsset = signal<PreviewAssetItem | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const tableFilter = signal("");
  const refreshTick = signal(0);
  let reqSeq = 0;
  cleanup(() => {
    reqSeq += 1;
  });

  const isEn = () => resolvedLocale() === "en";
  const baseId = () => props.testID ?? "sidepane-workspace-node";
  const target = computed(() => resolveWorkspaceTarget(props));

  const baseAsset = computed<PreviewAssetItem | null>(() => {
    const loaded = fetchedAsset();
    const tgt = target();
    if (loaded && (!tgt || loaded.id === tgt.id || loaded.uri === tgt.uri)) return loaded;
    const init = props.initialAsset ?? null;
    if (init && (!tgt || init.id === tgt.id || init.uri === tgt.uri)) return init;
    return null;
  });

  const displayAsset = computed<PreviewAssetItem | null>(() => {
    const item = baseAsset();
    if (!item || item.kind !== "table") return item;
    const q = tableFilter().trim();
    if (!q) return item;
    const filtered = filterTableRows(item.rows ?? [], q);
    return { ...item, rows: filtered, totalRows: filtered.length };
  });

  effect(() => {
    const tgt = target();
    const init = props.initialAsset ?? null;
    const tick = refreshTick();
    const seq = ++reqSeq;
    queueMicrotask(() => {
      if (seq !== reqSeq) return;
      tableFilter.set("");
      if (!tgt) {
        fetchedAsset.set(null);
        error.set(null);
        loading.set(false);
        return;
      }
      if (init && (init.id === tgt.id || init.uri === tgt.uri) && tick === 0) {
        fetchedAsset.set(init);
        error.set(null);
        loading.set(false);
        return;
      }
      loading.set(true);
      error.set(null);
      const loadPromise: Promise<PreviewAssetItem> =
        tgt.fetchKind === "memory"
          ? Promise.all([
              apiClient.listMemory(activeSpaceId()),
              apiClient.getMemoryConfig(activeSpaceId()).catch(() => null),
            ]).then(([memRes, cfg]) => ({
              uri: tgt.uri,
              kind: "page",
              id: tgt.id,
              title: props.title?.trim() || (isEn() ? "Memory Projection" : "记忆投影"),
              content: renderHotMemoryMarkdown(memRes.entries ?? [], {
                hotCap: cfg?.hot_token_cap ?? 4000,
                strategySlug: cfg?.strategy_skill_slug || "memory-default",
              }),
            }))
          : fetchFdbPreviewAsset({
              uri: tgt.uri,
              kind: tgt.fetchKind,
              id: tgt.id,
            });

      void loadPromise
        .then((asset) => {
          if (seq !== reqSeq) return;
          fetchedAsset.set(asset);
        })
        .catch((err) => {
          if (seq !== reqSeq) return;
          fetchedAsset.set(null);
          error.set(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (seq === reqSeq) loading.set(false);
        });
    });
  });

  const handleOpenInWorkspace = (asset: PreviewAssetItem) => {
    if (props.onOpenInWorkspace) {
      props.onOpenInWorkspace(asset);
      return;
    }
    if (asset.uri.startsWith("fdb://memory/")) {
      navigate("memory");
      return;
    }
    if (asset.kind === "table") {
      navigate("workspace", { workspaceKind: "table", tableId: asset.id });
    } else if (asset.kind === "file" || asset.kind === "code") {
      navigate("workspace", { workspaceKind: "file", fileId: asset.id });
    } else {
      navigate("workspace", { workspaceKind: "page", pageId: asset.id });
    }
  };

  return (
    <View testID={baseId()} class="flex-1 bg-background flex-col min-h-0">
      <If when={baseAsset()?.kind === "table" && !loading() && !error()}>
        <View
          testID={`${baseId()}-table-filter-bar`}
          class="px-3 py-1.5 border-b border-border bg-surface flex-row items-center gap-2 shrink-0"
        >
          <ToneIcon name="search" size={12} class="tint-ink-tertiary shrink-0" />
          <ToneInput
            testID={`${baseId()}-table-filter-input`}
            value={tableFilter()}
            placeholder={isEn() ? "Filter rows…" : "筛选表格行…"}
            accessibilityLabel={isEn() ? "Filter table rows" : "筛选表格行"}
            class="flex-1"
            onChange={(val) => tableFilter.set(val)}
          />
        </View>
      </If>

      <AssetPreviewPane
        asset={displayAsset()}
        loading={loading()}
        error={error()}
        testIDPrefix={baseId()}
        onRetry={() => refreshTick.update((n) => n + 1)}
        onRefresh={target() ? () => refreshTick.update((n) => n + 1) : undefined}
        onOpenInWorkspace={handleOpenInWorkspace}
      />
    </View>
  );
}
