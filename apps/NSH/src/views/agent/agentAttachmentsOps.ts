/**
 * Local attachment lifecycle, Space `@mention` catalog loading, and `fdb://` asset preview
 * controller extracted from `agentState.ts` to keep store modules focused (`<= 400L`).
 */
import { batch, type Signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import { activeServerId, activeSpaceId, navigate, pushToast } from "../../lib/store";
import {
  fetchFdbPreviewAsset,
  inferAttachmentKind,
  makeSlug,
  normalizeLocalAttachmentPath,
} from "./agentAssetOps";
import type { DynamicInspectorTab, InspectorTab } from "./agentTypes";
import type { AssetPreviewTarget, PreviewAssetItem } from "./AssetPreviewPane";
import {
  extractFdbResourceRefs,
  type FdbResourceKind,
  type FdbResourceRef,
  type MentionCandidate,
} from "./chatWorkspaceRefs";
import { animateAgentLayout } from "./motionPresets";

export interface AgentAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: "image" | "pdf" | "code" | "file" | "clipboard-text";
  mimeType?: string;
  uploading?: boolean;
  uploadError?: string | null;
  uri?: string;
  localPath?: string;
  blobKey?: string | null;
  textContent?: string;
}

export interface AgentAttachmentsOpsContext {
  attachments: Signal<AgentAttachmentItem[]>;
  workspaceMentions: Signal<MentionCandidate[]>;
  previewAsset: Signal<PreviewAssetItem | null>;
  previewLoading: Signal<boolean>;
  previewError: Signal<string | null>;
  previewTarget: Signal<AssetPreviewTarget | null>;
  openDynamicTabs: Signal<DynamicInspectorTab[]>;
  inspectorOpen: Signal<boolean>;
  inspectorTab: Signal<InspectorTab>;
  openLocalFilePreview: (relPath: string, line?: number | null, endLine?: number | null) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAgentAttachmentsOps(ctx: AgentAttachmentsOpsContext) {
  let previewSeq = 0;
  let lastPreviewRef: FdbResourceRef | null = null;

  const isEn = () => resolvedLocale() === "en";
  const failToast = (title: string, err: unknown) =>
    pushToast({ title, description: errorMessage(err), severity: "danger" });

  const loadWorkspaceMentions = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) {
      ctx.workspaceMentions.set([]);
      return;
    }
    const [wsRes, kbRes, tblRes] = await Promise.all([
      apiClient.listWorkspaceNodes(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listKbTree(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listTables(spaceId).catch(() => ({ tables: [] })),
    ]);
    const seenUri = new Set<string>();
    const out: MentionCandidate[] = [];
    const add = (
      kind: FdbResourceKind,
      id: string,
      title: string,
      uriHint?: string,
      subtitle?: string,
    ) => {
      const uri =
        (uriHint ? extractFdbResourceRefs(uriHint)[0]?.uri : undefined) ?? `fdb://${kind}/${id}`;
      if (!id || seenUri.has(uri)) return;
      seenUri.add(uri);
      out.push({
        id: uri,
        group: "workspace",
        slug: makeSlug(title, id),
        label: title.trim() || id,
        subtitle: subtitle ?? kind,
        resourceKind: kind,
        insertText: `${uri} `,
      });
    };
    for (const n of wsRes.nodes) {
      if (
        !n.archived_at &&
        (n.node_kind === "page" || n.node_kind === "table" || n.node_kind === "file")
      ) {
        add(n.node_kind as FdbResourceKind, n.id, n.title_cache, n.target_uri);
      }
    }
    for (const kb of kbRes.nodes) {
      if (kb.kind === "page" || kb.kind === "file") add(kb.kind, kb.id, kb.title);
    }
    for (const tbl of tblRes.tables) {
      add("table", tbl.id, tbl.name, undefined, tbl.description ?? "table");
    }
    ctx.workspaceMentions.set(out);
  };

  const attachLocalPath = async (
    rawPath: string,
    showToast = true,
  ): Promise<AgentAttachmentItem | null> => {
    const picked = normalizeLocalAttachmentPath(rawPath);
    if (!picked) return null;
    const filename = picked.split(/[/\\]/).pop()?.trim() || picked;
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimistic: AgentAttachmentItem = {
      id: tempId,
      name: filename,
      kind: inferAttachmentKind(filename),
      uploading: true,
      uploadError: null,
      localPath: picked,
    };
    ctx.attachments.update((list) => [...list, optimistic]);
    try {
      const spaceId = activeSpaceId();
      const node = await apiClient.uploadKbLocalFile(spaceId, picked, null, {
        serverId: activeServerId() || undefined,
        filename,
      });
      const resolved: AgentAttachmentItem = {
        id: node.id,
        name: node.title || filename,
        sizeBytes: node.size_bytes ?? undefined,
        kind: inferAttachmentKind(node.title || filename),
        mimeType: node.mime_type ?? undefined,
        uploading: false,
        uploadError: null,
        uri: spaceId ? `fdb://${spaceId}/file/${node.id}` : `fdb://file/${node.id}`,
        localPath: picked,
      };
      ctx.attachments.update((list) => list.map((item) => (item.id === tempId ? resolved : item)));
      if (showToast) {
        pushToast({
          title: isEn() ? `Attached ${resolved.name}` : `已添加附件：${resolved.name}`,
          severity: "success",
        });
      }
      return resolved;
    } catch (err) {
      const errMsg = errorMessage(err);
      const failedItem: AgentAttachmentItem = {
        ...optimistic,
        uploading: false,
        uploadError: errMsg,
      };
      ctx.attachments.update((list) => list.map((item) => (item.id === tempId ? failedItem : item)));
      if (showToast) {
        pushToast({
          title: isEn() ? `Attachment upload failed (${filename})` : `附件上传失败（${filename}）`,
          description: errMsg,
          severity: "danger",
        });
      }
      return failedItem;
    }
  };

  const pickAndAttachLocalFile = async (): Promise<AgentAttachmentItem | null> => {
    let picked: string | null = null;
    try {
      picked = await FileDialog.openFile();
    } catch (err) {
      failToast(isEn() ? "Unable to open file picker" : "无法打开文件选择器", err);
      return null;
    }
    if (!picked) return null;
    return attachLocalPath(picked, true);
  };

  const addAttachmentPaths = async (paths: string[]) => {
    const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
    if (cleanPaths.length === 0) return;
    await Promise.all(cleanPaths.map((p) => attachLocalPath(p, cleanPaths.length === 1)));
  };

  const addAttachmentFiles = (
    files: {
      name?: string;
      size?: number;
      type?: string;
      textContent?: string;
      kind?: AgentAttachmentItem["kind"];
      uri?: string;
    }[],
  ) => {
    if (files.length === 0) return;
    const nextItems: AgentAttachmentItem[] = files.map((f, idx) => {
      const name = (f.name || "").trim() || `attachment-${Date.now()}-${idx}`;
      return {
        id: `att-file-${Date.now()}-${idx}`,
        name,
        sizeBytes: typeof f.size === "number" && Number.isFinite(f.size) ? f.size : undefined,
        kind: f.kind ?? inferAttachmentKind(name),
        mimeType: f.type || undefined,
        uri: f.uri,
        textContent: f.textContent,
        uploading: false,
        uploadError: null,
      };
    });
    ctx.attachments.update((list) => [...list, ...nextItems]);
  };

  const removeAttachment = (id: string) =>
    ctx.attachments.update((list) => list.filter((item) => item.id !== id));
  const clearAttachments = () => ctx.attachments.set([]);

  const openFilePreview = (relPath: string, line?: number | null, endLine?: number | null) => {
    batch(() => {
      ctx.previewAsset.set(null);
      ctx.previewLoading.set(false);
      ctx.previewError.set(null);
    });
    ctx.openLocalFilePreview(relPath, line, endLine);
  };

  const openFdbAssetPreview = async (ref: FdbResourceRef) => {
    lastPreviewRef = ref;
    const seq = ++previewSeq;
    animateAgentLayout(180);
    batch(() => {
      ctx.previewTarget.set(null);
      ctx.openDynamicTabs.update((tabs) => (tabs.includes("preview") ? tabs : [...tabs, "preview"]));
      ctx.inspectorOpen.set(true);
      ctx.inspectorTab.set("preview");
      ctx.previewLoading.set(true);
      ctx.previewError.set(null);
    });
    try {
      const item = await fetchFdbPreviewAsset(ref);
      if (seq === previewSeq) {
        batch(() => {
          ctx.previewAsset.set(item);
          ctx.previewLoading.set(false);
          ctx.previewError.set(null);
        });
      }
    } catch (err) {
      if (seq !== previewSeq) return;
      batch(() => {
        ctx.previewLoading.set(false);
        ctx.previewError.set(errorMessage(err));
      });
      failToast(isEn() ? "Failed to load asset preview" : "加载资产预览失败", err);
    }
  };

  const refreshAssetPreview = async () => {
    if (lastPreviewRef) await openFdbAssetPreview(lastPreviewRef);
  };

  const openPreviewInWorkspace = () => {
    const asset = ctx.previewAsset();
    if (!asset) return;
    if (asset.kind === "page") navigate("pages", { pageId: asset.id });
    else if (asset.kind === "table") navigate("tables", { tableId: asset.id });
    else navigate("files", { fileId: asset.id });
  };

  return {
    loadWorkspaceMentions,
    pickAndAttachLocalFile,
    addAttachmentPaths,
    addAttachmentFiles,
    removeAttachment,
    clearAttachments,
    openFilePreview,
    openFdbAssetPreview,
    refreshAssetPreview,
    openPreviewInWorkspace,
  };
}
