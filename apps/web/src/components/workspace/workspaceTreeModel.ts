import type { DocumentId, DocumentSummary, MemoryEntryView, SpaceId, TableId } from '../../api/types';
import type { WorkspaceCreateNodeOption, WorkspaceNode, WorkspaceNodeId, WorkspaceNodeReorderItem } from '../../api/workspaceTypes';

export const MEMORY_PROJECTION_FOLDER_KIND = 'memory_projection_folder';
export const MEMORY_PROJECTION_FILE_KIND = 'memory_projection_file';
const DOC_SEGMENTS = new Set(['page', 'pages', 'file', 'files', 'doc', 'kb']);
const TABLE_SEGMENTS = new Set(['table', 'tables']);

export const isVirtualMemoryNode = (node: WorkspaceNode): boolean =>
  node.node_kind === MEMORY_PROJECTION_FOLDER_KIND || node.node_kind === MEMORY_PROJECTION_FILE_KIND;
export const buildPageTargetUri = (spaceId: SpaceId, docId: DocumentId) => `fdb://${spaceId}/page/${docId}`;
export const buildFileTargetUri = (spaceId: SpaceId, docId: DocumentId) => `fdb://${spaceId}/file/${docId}`;
export const buildTableTargetUri = (spaceId: SpaceId, tableId: TableId) => `fdb://${spaceId}/table/${tableId}`;

export function canCreateChildUnderNode(
  node: WorkspaceNode,
  nodeTypes?: readonly Pick<WorkspaceCreateNodeOption, 'provider_plugin' | 'node_kind' | 'supports_children'>[],
): boolean {
  if (isVirtualMemoryNode(node) || node.node_kind === 'file') return false;
  if (nodeTypes && nodeTypes.length > 0) {
    const matched = nodeTypes.find(
      (opt) => opt.provider_plugin === node.provider_plugin && opt.node_kind === node.node_kind,
    );
    if (matched) return matched.supports_children;
  }
  return true;
}

function extractTargetId(uri: string, allowed: ReadonlySet<string>): string | null {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('fdb://')) return null;
  const segs = (trimmed.slice(6).split(/[?#]/)[0]?.replace(/\/+$/, '') ?? '').split('/').filter(Boolean);
  if (segs.length < 2) return null;
  const last = segs[segs.length - 1] ?? '';
  return last && allowed.has((segs[segs.length - 2] ?? '').toLowerCase()) ? last : null;
}

export const extractDocIdFromUri = (uri: string): DocumentId | null => extractTargetId(uri, DOC_SEGMENTS);
export const extractTableIdFromUri = (uri: string): TableId | null => extractTargetId(uri, TABLE_SEGMENTS);

export function nodeKindDisplayLabel(kind: string): string {
  if (kind === 'page') return '文档';
  if (kind === 'file') return '文件';
  if (kind === 'table') return '数据表';
  if (kind === 'folder') return '文件夹';
  return kind === MEMORY_PROJECTION_FOLDER_KIND || kind === MEMORY_PROJECTION_FILE_KIND ? '只读记忆' : '节点';
}

export interface UnifiedWorkspaceTree {
  useWorkspaceTree: boolean; nodeById: Map<WorkspaceNodeId, WorkspaceNode>;
  childrenByParent: Map<WorkspaceNodeId | 'root', WorkspaceNode[]>;
  pinnedNodes: WorkspaceNode[]; docNodeByDocId: Map<DocumentId, WorkspaceNode>; unindexedDocuments: DocumentSummary[];
}

export function buildUnifiedWorkspaceTree(
  workspaceNodes: readonly WorkspaceNode[], trashedNodes: readonly WorkspaceNode[], documents: readonly DocumentSummary[],
): UnifiedWorkspaceTree {
  const active = workspaceNodes.filter((n) => !n.archived_at);
  const nodeById = new Map<WorkspaceNodeId, WorkspaceNode>();
  const docNodeByDocId = new Map<DocumentId, WorkspaceNode>();
  for (const node of active) {
    nodeById.set(node.id, node);
    if (!isVirtualMemoryNode(node) && (node.node_kind === 'page' || node.node_kind === 'file')) {
      const docId = extractDocIdFromUri(node.target_uri);
      if (docId && !docNodeByDocId.has(docId)) docNodeByDocId.set(docId, node);
    }
  }
  const archivedDocIds = new Set<DocumentId>();
  for (const t of trashedNodes) { const id = extractDocIdFromUri(t.target_uri); if (id) archivedDocIds.add(id); }
  const childrenByParent = new Map<WorkspaceNodeId | 'root', WorkspaceNode[]>();
  const pinnedNodes: WorkspaceNode[] = [];
  for (const node of active) {
    const key: WorkspaceNodeId | 'root' = node.parent_id && node.parent_id !== node.id && nodeById.has(node.parent_id) ? node.parent_id : 'root';
    const bucket = childrenByParent.get(key);
    if (bucket) bucket.push(node); else childrenByParent.set(key, [node]);
    if (node.is_pinned && !isVirtualMemoryNode(node)) pinnedNodes.push(node);
  }
  const cmp = (a: WorkspaceNode, b: WorkspaceNode) => a.position !== b.position ? a.position - b.position : a.title_cache.localeCompare(b.title_cache, 'zh-Hans-CN');
  for (const list of childrenByParent.values()) list.sort(cmp);
  pinnedNodes.sort(cmp);
  const unindexedDocuments = active.length > 0 ? documents.filter((d) => !docNodeByDocId.has(d.id) && !archivedDocIds.has(d.id)) : [];
  return { useWorkspaceTree: active.length > 0, nodeById, childrenByParent, pinnedNodes, docNodeByDocId, unindexedDocuments };
}

export function computeMoveReorderItems(
  siblings: readonly WorkspaceNode[], nodeId: WorkspaceNodeId, direction: 'up' | 'down',
): WorkspaceNodeReorderItem[] | null {
  const movable = siblings.filter((n) => !isVirtualMemoryNode(n));
  const idx = movable.findIndex((n) => n.id === nodeId);
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= movable.length) return null;
  const next = [...movable];
  [next[idx], next[swapIdx]] = [next[swapIdx]!, next[idx]!];
  return next.map((node, i) => ({ id: node.id, parent_id: node.parent_id ?? null, position: (i + 1) * 1000 }));
}

export function buildWorkspaceBreadcrumb(spaceName: string, nodeId: WorkspaceNodeId | null, nodeById: ReadonlyMap<WorkspaceNodeId, WorkspaceNode>): string[] {
  const chain: string[] = [];
  let cursor: WorkspaceNodeId | null | undefined = nodeId;
  const seen = new Set<WorkspaceNodeId>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = nodeById.get(cursor);
    if (!node) break;
    chain.unshift(node.title_cache || nodeKindDisplayLabel(node.node_kind));
    cursor = node.parent_id;
  }
  return [spaceName, ...chain];
}

export interface MemoryProjectionPreview { title: string; subtitle: string; markdown: string; }

export function buildMemoryProjectionPreview(node: WorkspaceNode, entries: readonly MemoryEntryView[]): MemoryProjectionPreview {
  const uri = node.target_uri;
  if (uri.endsWith('/memory/MEMORY.md')) {
    const hot = entries.filter((e) => (e.tier ?? 'hot_index') === 'hot_index');
    const lines = hot.map((e) => `- **[${e.kind}]**${e.topic_path ? ` \`${e.topic_path}\`` : ''} ${e.summary_line?.trim() || e.content.trim()}`);
    return { title: 'MEMORY.md', subtitle: `热层记忆投影 · ${hot.length} 条记录`, markdown: lines.length ? `# Space Memory Index\n\n${lines.join('\n')}` : '当前空间暂无热层记忆条目。' };
  }
  const idx = uri.indexOf('/memory/topics/');
  const relTopic = idx >= 0 ? uri.slice(idx + 15).replace(/\.md$/i, '') : node.title_cache.replace(/\.md$/i, '');
  const matched = entries.filter((e) => {
    const short = e.id.replace(/-/g, '').slice(0, 8);
    const base = e.topic_path?.trim() || `general-${short}`;
    return base === relTopic || `${base}-${short}` === relTopic;
  });
  if (matched.length === 0) return { title: node.title_cache, subtitle: '冷层主题记忆投影 · 只读', markdown: `> 虚拟投影路径：\`${uri}\`\n\n暂无匹配的记忆内容。` };
  const blocks = matched.map((e) => {
    const tags = e.tags.length ? `\n\n标签：${e.tags.map((t) => `\`${t}\``).join(' ')}` : '';
    const src = e.source_uri ? `\n\n> 来源：\`${e.source_uri}\`` : '';
    return `## ${e.summary_line?.trim() || e.topic_path || e.kind}\n\n${e.content}${tags}${src}`;
  });
  return { title: node.title_cache, subtitle: `冷层主题记忆投影 · ${matched.length} 条记录`, markdown: blocks.join('\n\n---\n\n') };
}
