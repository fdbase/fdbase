/** Virtual memory projection helpers (ADR-0006), unmount-flushing delete queue, and 409 node resolver. */
import { ApiError, apiClient } from "../../lib/api";
import type { CreateWorkspaceNodeRequest, MemoryEntry, UpdateWorkspaceNodeRequest, WorkspaceNode } from "../../lib/types";

export const MEMORY_PROJECTION_FOLDER_KIND = "memory_projection_folder";
export const MEMORY_PROJECTION_FILE_KIND = "memory_projection_file";

export function isVirtualMemoryNodeKind(kind: string | null | undefined): boolean {
  return kind === MEMORY_PROJECTION_FOLDER_KIND || kind === MEMORY_PROJECTION_FILE_KIND;
}
export function isVirtualMemoryNode(node: Pick<WorkspaceNode, "node_kind"> | null | undefined): boolean {
  return Boolean(node && isVirtualMemoryNodeKind(node.node_kind));
}
export function isVirtualMemoryFolderNode(node: Pick<WorkspaceNode, "node_kind"> | null | undefined): boolean {
  return node?.node_kind === MEMORY_PROJECTION_FOLDER_KIND;
}
export function isVirtualMemoryFileNode(node: Pick<WorkspaceNode, "node_kind"> | null | undefined): boolean {
  return node?.node_kind === MEMORY_PROJECTION_FILE_KIND;
}
export function isFolderLikeWorkspaceNode(node: Pick<WorkspaceNode, "node_kind"> | null | undefined): boolean {
  return node?.node_kind === "folder" || node?.node_kind === MEMORY_PROJECTION_FOLDER_KIND;
}

export interface ParsedMemoryProjectionTarget {
  spaceId: string;
  relPath: string;
  kind: "folder" | "hot_doc" | "topic_note";
  topicKey: string | null;
}

export function parseMemoryProjectionUri(uri: string | null | undefined): ParsedMemoryProjectionTarget | null {
  if (!uri) return null;
  const match = /^fdb:\/\/([^/]+)\/memory-projection\/(.+?)(?:[?#].*)?$/i.exec(uri.trim());
  if (!match) return null;
  const spaceId = decodeURIComponent(match[1]);
  const relPath = decodeURIComponent(match[2]).replace(/^\/+|\/+$/g, "");
  if (!relPath) return null;
  if (relPath === "memory/MEMORY.md") return { spaceId, relPath, kind: "hot_doc", topicKey: null };
  if (relPath.startsWith("memory/topics/") && relPath.endsWith(".md")) {
    return { spaceId, relPath, kind: "topic_note", topicKey: relPath.slice("memory/topics/".length, -3) || null };
  }
  return { spaceId, relPath, kind: "folder", topicKey: null };
}

export function matchMemoryProjectionEntries(entries: readonly MemoryEntry[], target: ParsedMemoryProjectionTarget | null): MemoryEntry[] {
  if (!target) return [];
  if (target.kind === "hot_doc") return entries.filter((e) => (e.tier ?? "cold_note") === "hot_index");
  if (target.kind === "topic_note" && target.topicKey) {
    const key = target.topicKey.trim().replace(/^\/+|\/+$/g, "");
    const cold = entries.filter((e) => (e.tier ?? "cold_note") === "cold_note");
    const exact = cold.filter((e) => {
      const tp = (e.topic_path ?? "").trim().replace(/^\/+|\/+$/g, "");
      return tp.length > 0 && tp === key;
    });
    if (exact.length > 0) return exact;
    return cold.filter((e) => {
      const tp = (e.topic_path ?? "").trim().replace(/^\/+|\/+$/g, "");
      const short = e.id.replace(/-/g, "").slice(0, 8).toLowerCase();
      return !tp ? key === `general-${short}` : key === `${tp}-${short}`;
    });
  }
  return [];
}

export interface PendingDeleteQueue {
  schedule: (id: string, commit: () => void, delayMs?: number) => void;
  cancel: (id: string) => boolean;
  flushAll: () => number;
  size: () => number;
}

export function createPendingDeleteQueue(): PendingDeleteQueue {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; commit: () => void }>();
  const schedule = (id: string, onCommit: () => void, delayMs = 6200) => {
    const existing = pending.get(id);
    if (existing) { clearTimeout(existing.timer); pending.delete(id); }
    let committed = false;
    const commit = () => { if (committed) return; committed = true; pending.delete(id); onCommit(); };
    pending.set(id, { timer: setTimeout(commit, delayMs), commit });
  };
  const cancel = (id: string): boolean => {
    const entry = pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    pending.delete(id);
    return true;
  };
  const flushAll = (): number => {
    const entries = Array.from(pending.values());
    pending.clear();
    for (const entry of entries) { clearTimeout(entry.timer); entry.commit(); }
    return entries.length;
  };
  return { schedule, cancel, flushAll, size: () => pending.size };
}

export interface WorkspaceNodeRegisterApi {
  createWorkspaceNode: (spaceId: string, body: CreateWorkspaceNodeRequest) => Promise<WorkspaceNode>;
  listWorkspaceNodes: (spaceId: string) => Promise<{ nodes: WorkspaceNode[] }>;
  updateWorkspaceNode: (nodeId: string, body: UpdateWorkspaceNodeRequest) => Promise<WorkspaceNode>;
}

function isHttpStatus(err: unknown, status: number): boolean {
  if (err instanceof ApiError) return err.status === status;
  return Boolean(err && typeof err === "object" && "status" in err && (err as { status?: unknown }).status === status);
}

function extractTargetId(node: Pick<WorkspaceNode, "id" | "target_uri">): string {
  const match = /^fdb:\/\/[^/]+\/[^/]+\/([^/?#]+)/i.exec((node.target_uri ?? "").trim());
  return match ? decodeURIComponent(match[1]) : node.id;
}

export async function registerOrResolveWorkspaceNode(opts: {
  spaceId: string;
  createPayload: CreateWorkspaceNodeRequest;
  fallbackNode: WorkspaceNode;
  usingFallback: boolean;
  api?: WorkspaceNodeRegisterApi;
}): Promise<{ node: WorkspaceNode; reloadedNodes: WorkspaceNode[] | null }> {
  const { spaceId, createPayload, fallbackNode, usingFallback } = opts;
  if (usingFallback) return { node: fallbackNode, reloadedNodes: null };
  const api = opts.api ?? apiClient;
  try {
    return { node: await api.createWorkspaceNode(spaceId, createPayload), reloadedNodes: null };
  } catch (err) {
    if (!isHttpStatus(err, 409)) return { node: fallbackNode, reloadedNodes: null };
  }
  try {
    const res = await api.listWorkspaceNodes(spaceId);
    const activeNodes = (res.nodes ?? []).filter((n) => !(typeof n.archived_at === "string" && n.archived_at.trim().length > 0));
    const targetId = extractTargetId(fallbackNode);
    const existing =
      activeNodes.find((n) => n.target_uri === createPayload.target_uri) ??
      activeNodes.find((n) => n.node_kind === createPayload.node_kind && extractTargetId(n) === targetId);
    if (!existing) return { node: fallbackNode, reloadedNodes: activeNodes.length > 0 ? activeNodes : null };

    const patch: UpdateWorkspaceNodeRequest = {};
    const { parent_id, position, title_cache, icon, cover_url, cover_position } = createPayload;
    if (parent_id !== undefined && (existing.parent_id ?? null) !== (parent_id ?? null)) patch.parent_id = parent_id;
    if (position !== undefined && existing.position !== position) patch.position = position;
    if (title_cache?.trim() && existing.title_cache !== title_cache) patch.title_cache = title_cache;
    if (icon !== undefined && (existing.icon ?? null) !== (icon ?? null)) patch.icon = icon;
    if (cover_url !== undefined && (existing.cover_url ?? null) !== (cover_url ?? null)) patch.cover_url = cover_url;
    if (cover_position !== undefined && existing.cover_position !== cover_position) patch.cover_position = cover_position;

    let resolvedNode = existing;
    if (Object.keys(patch).length > 0) {
      try {
        const patched = await api.updateWorkspaceNode(existing.id, patch);
        if (patched?.id) resolvedNode = { ...existing, ...patched };
      } catch { /* keep existing server node */ }
    }
    return { node: resolvedNode, reloadedNodes: activeNodes.map((n) => (n.id === resolvedNode.id ? resolvedNode : n)) };
  } catch {
    return { node: fallbackNode, reloadedNodes: null };
  }
}
