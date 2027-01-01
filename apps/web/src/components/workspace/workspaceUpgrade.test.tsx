import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DocumentSummary, MemoryEntryView } from '../../api/types';
import type { WorkspaceNode } from '../../api/workspaceTypes';
import {
  BlockWorkspaceEditor,
  extractFdbEmbeds,
  matchWikiLinkTrigger,
} from './BlockWorkspaceEditor';
import { WorkspaceTreePanel } from './WorkspaceTreePanel';
import {
  buildMemoryProjectionPreview,
  buildUnifiedWorkspaceTree,
  computeMoveReorderItems,
  extractDocIdFromUri,
  extractTableIdFromUri,
  MEMORY_PROJECTION_FILE_KIND,
  MEMORY_PROJECTION_FOLDER_KIND,
} from './workspaceTreeModel';

function makeNode(overrides: Partial<WorkspaceNode>): WorkspaceNode {
  return {
    id: 'node-1',
    org_id: 'org-1',
    space_id: 'space-1',
    parent_id: null,
    position: 1000,
    provider_plugin: 'core.workspace',
    node_kind: 'page',
    target_uri: 'fdb://space-1/page/doc-1',
    title_cache: 'Root Page',
    icon: 'file-text',
    cover_url: null,
    cover_position: 0.5,
    is_pinned: false,
    archived_at: null,
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeDoc(id: string, title: string): DocumentSummary {
  return {
    id,
    org_id: 'org-1',
    space_id: 'space-1',
    folder_id: null,
    title,
    kind: 'markdown',
    mime_type: 'text/markdown',
    size_bytes: 120,
    excerpt: '',
    version: 1,
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('workspaceTreeModel', () => {
  it('extracts doc and table IDs across URI variants', () => {
    expect(extractDocIdFromUri('fdb://s1/page/doc-a')).toBe('doc-a');
    expect(extractDocIdFromUri('fdb://s1/file/file-b?v=2')).toBe('file-b');
    expect(extractDocIdFromUri('fdb://s1/kb/doc/doc-c')).toBe('doc-c');
    expect(extractDocIdFromUri('fdb://s1/table/tbl-1')).toBeNull();
    expect(extractTableIdFromUri('fdb://s1/table/tbl-1')).toBe('tbl-1');
    expect(extractTableIdFromUri('fdb://s1/tables/tbl-2#grid')).toBe('tbl-2');
  });

  it('builds nested unified tree, pins, merges unindexed docs, and excludes trashed docs', () => {
    const rootPage = makeNode({
      id: 'n-root',
      position: 1000,
      is_pinned: true,
      target_uri: 'fdb://space-1/page/doc-1',
      title_cache: '架构总览',
    });
    const childPage = makeNode({
      id: 'n-child',
      parent_id: 'n-root',
      position: 1000,
      target_uri: 'fdb://space-1/page/doc-2',
      title_cache: '子页面',
    });
    const memFolder = makeNode({
      id: 'n-mem',
      position: 2000,
      node_kind: MEMORY_PROJECTION_FOLDER_KIND,
      target_uri: 'fdb://space-1/memory-projection/memory',
      title_cache: 'memory',
      is_pinned: true, // virtual memory nodes must never enter pinned list
    });
    const trashed = makeNode({
      id: 'n-trash',
      target_uri: 'fdb://space-1/page/doc-trashed',
      title_cache: '已删除文档',
      archived_at: '2026-01-02T00:00:00Z',
    });

    const docs = [
      makeDoc('doc-1', '架构总览'),
      makeDoc('doc-2', '子页面'),
      makeDoc('doc-unindexed', '历史遗留文档'),
      makeDoc('doc-trashed', '已删除文档'),
    ];

    const tree = buildUnifiedWorkspaceTree(
      [rootPage, childPage, memFolder],
      [trashed],
      docs,
    );

    expect(tree.useWorkspaceTree).toBe(true);
    expect(tree.pinnedNodes.map((n) => n.id)).toEqual(['n-root']);
    expect(tree.childrenByParent.get('n-root')?.map((n) => n.id)).toEqual([
      'n-child',
    ]);
    expect(tree.unindexedDocuments.map((d) => d.id)).toEqual(['doc-unindexed']);

    // Fallback when workspace_nodes is empty
    const legacy = buildUnifiedWorkspaceTree([], [], docs);
    expect(legacy.useWorkspaceTree).toBe(false);
  });

  it('computes sibling reorder items and ignores virtual memory nodes', () => {
    const a = makeNode({ id: 'n-a', position: 1000 });
    const b = makeNode({ id: 'n-b', position: 2000 });
    const mem = makeNode({
      id: 'n-mem',
      position: 3000,
      node_kind: MEMORY_PROJECTION_FOLDER_KIND,
    });

    expect(computeMoveReorderItems([a, b, mem], 'n-a', 'up')).toBeNull();
    expect(computeMoveReorderItems([a, b, mem], 'n-b', 'down')).toBeNull();
    expect(computeMoveReorderItems([a, b, mem], 'n-b', 'up')).toEqual([
      { id: 'n-b', parent_id: null, position: 1000 },
      { id: 'n-a', parent_id: null, position: 2000 },
    ]);
  });

  it('formats read-only memory projection previews for MEMORY.md and topics', () => {
    const memFile = makeNode({
      id: 'n-hot',
      node_kind: MEMORY_PROJECTION_FILE_KIND,
      target_uri: 'fdb://space-1/memory-projection/memory/MEMORY.md',
      title_cache: 'MEMORY.md',
    });
    const entry: MemoryEntryView = {
      id: 'm-1',
      org_id: 'org-1',
      space_id: 'space-1',
      provider_id: 'builtin.space',
      strategy_skill_slug: 'default',
      kind: 'decision',
      tier: 'hot_index',
      topic_path: 'arch/db',
      summary_line: 'PG17 为唯一真源',
      content: 'PG17 为唯一真源',
      source_uri: 'fdb://space-1/page/doc-1',
      source_label: '架构',
      tags: ['pg17'],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    const preview = buildMemoryProjectionPreview(memFile, [entry]);
    expect(preview.title).toBe('MEMORY.md');
    expect(preview.markdown).toContain('PG17 为唯一真源');
  });
});

describe('BlockWorkspaceEditor WikiLink & clickable fdb-embed', () => {
  it('detects [[ wikilink trigger and ignores closed links', () => {
    expect(matchWikiLinkTrigger('参考 [[架构')).toEqual({
      query: '架构',
      startOffset: 3,
    });
    expect(matchWikiLinkTrigger('参考 [[架构]] 后继续')).toBeNull();
  });

  it('parses YAML and JSON fdb-embed blocks and renders clickable actions for page/file/table', () => {
    const md = [
      '```fdb-embed',
      'uri: fdb://space-1/page/page-123',
      '```',
      '```fdb-embed',
      'uri: fdb://space-1/file/file-456',
      '```',
      '```fdb-embed',
      '{"kind":"table","table_id":"tbl-789","space_id":"space-1","title":"发布清单"}',
      '```',
    ].join('\n');

    const embeds = extractFdbEmbeds(md);
    expect(embeds.map((e) => `${e.kind}:${e.resourceId}`)).toEqual([
      'page:page-123',
      'file:file-456',
      'table:tbl-789',
    ]);

    const html = renderToStaticMarkup(
      <BlockWorkspaceEditor
        spaceId="space-1"
        value={md}
        mode="preview"
        onChange={() => {}}
        onOpenDocument={() => {}}
        onOpenTable={() => {}}
      />,
    );
    expect(html).toContain('打开页面');
    expect(html).toContain('打开文件');
    expect(html).toContain('打开表格');
    expect(html).toContain('发布清单');
  });
});

describe('WorkspaceTreePanel read-only virtual memory protection', () => {
  it('renders Favorites, nested nodes, and read-only badge with zero write menus on virtual memory nodes', () => {
    const pageNode = makeNode({
      id: 'n-p',
      title_cache: '项目总览',
      is_pinned: true,
    });
    const memNode = makeNode({
      id: 'n-m',
      position: 2000,
      node_kind: MEMORY_PROJECTION_FILE_KIND,
      target_uri: 'fdb://space-1/memory-projection/memory/MEMORY.md',
      title_cache: 'MEMORY.md',
    });
    const unifiedTree = buildUnifiedWorkspaceTree([pageNode, memNode], [], []);

    const html = renderToStaticMarkup(
      <WorkspaceTreePanel
        unifiedTree={unifiedTree}
        expandedNodes={{}}
        selectedDocumentId={null}
        selectedMemoryNodeId={null}
        activeDocId={null}
        activeDocEditTitle=""
        openMenuKey={null}
        onToggleNodeExpanded={() => {}}
        onSetRowMenuOpen={() => {}}
        onSelectDocument={() => {}}
        onSelectMemoryNode={() => {}}
        onTogglePinNode={() => {}}
        onCreateSubpage={() => {}}
        onUploadSubfile={() => {}}
        onDuplicateNode={() => {}}
        onMoveNode={() => {}}
        onRenameNode={() => {}}
        onArchiveNode={() => {}}
        renderUnindexedDocRow={() => null}
      />,
    );

    expect(html).toContain('收藏');
    expect(html).toContain('项目总览');
    expect(html).toContain('MEMORY.md');
    expect(html).toContain('ws-readonly-pill');
    expect(html).toContain('项目总览 更多操作');
    expect(html).not.toContain('MEMORY.md 更多操作');
  });
});
