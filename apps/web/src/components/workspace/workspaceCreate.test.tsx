import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../api/client';
import type { DocumentDetail } from '../../api/types';
import type { WorkspaceCreateNodeOption, WorkspaceNode, WorkspacePageTemplate } from '../../api/workspaceTypes';
import { installMiniDom, type MiniNode } from '../../test/miniDom';

const apiMocks = vi.hoisted(() => ({
  getWorkspaceCreateOptions: vi.fn(), createWorkspaceNode: vi.fn(), listWorkspaceNodes: vi.fn(),
  updateWorkspaceNode: vi.fn(), deleteWorkspaceNode: vi.fn(), createKbDocument: vi.fn(),
  deleteKbDocument: vi.fn(), createTable: vi.fn(),
}));

vi.mock('../../api/workspace', () => ({
  ...apiMocks, duplicateWorkspaceNode: vi.fn(), listTrashWorkspaceNodes: vi.fn(),
  permanentDeleteWorkspaceNode: vi.fn(), reorderWorkspaceNodes: vi.fn(), restoreWorkspaceNode: vi.fn(),
}));
vi.mock('../../api/endpoints', () => ({
  createKbDocument: apiMocks.createKbDocument, deleteKbDocument: apiMocks.deleteKbDocument,
  createTable: apiMocks.createTable, updateKbDocument: vi.fn(),
}));

import {
  buildFallbackWorkspaceCreateOptions, DEFAULT_BLANK_PAGE_TITLE, DEFAULT_WORKSPACE_PAGE_TEMPLATES,
  fetchWorkspaceCreateOptionsWithFallback, isDefaultUntitledPageTitle,
} from '../../api/workspaceCreateDefaults';
import { resolveTemplateTitle, useWorkspaceCreate } from '../../hooks/useWorkspaceCreate';
import { EmptyPageStarter } from './EmptyPageStarter';
import { WorkspaceCreateMenu } from './WorkspaceCreateMenu';
import { WorkspaceNodeMenuItems, WorkspaceTreePanel, type WorkspaceNodeMenuItemsProps, type WorkspaceTreePanelProps } from './WorkspaceTreePanel';
import { buildUnifiedWorkspaceTree, canCreateChildUnderNode, MEMORY_PROJECTION_FILE_KIND, MEMORY_PROJECTION_FOLDER_KIND } from './workspaceTreeModel';

const SAMPLE_EXT: WorkspaceCreateNodeOption = {
  provider_plugin: 'ext.whiteboard', node_kind: 'whiteboard', group: 'extension', create_mode: 'plugin_resource',
  title_zh: '协作白板', title_en: 'Whiteboard', description_zh: '多人自由画布', description_en: 'Canvas',
  icon: 'layers', supports_children: true,
};
const noop = () => {};
const makeNode = (o: Partial<WorkspaceNode>): WorkspaceNode => ({
  id: 'node-1', org_id: 'org-1', space_id: 'space-1', parent_id: null, position: 1000,
  provider_plugin: 'core.workspace', node_kind: 'page', target_uri: 'fdb://space-1/page/doc-1',
  title_cache: '架构总览', icon: 'file-text', cover_url: null, cover_position: 0.5, is_pinned: false,
  archived_at: null, created_by: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...o,
});
const makeDoc = (o: Partial<DocumentDetail> = {}): DocumentDetail => ({
  id: 'doc-new', org_id: 'org-1', space_id: 'space-1', folder_id: null, title: DEFAULT_BLANK_PAGE_TITLE,
  kind: 'markdown', mime_type: 'text/markdown', size_bytes: 0, version: 1, content_md: '',
  created_by: null, updated_by: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...o,
});
const baseTreeProps = (nodes: WorkspaceNode[], o: Partial<WorkspaceTreePanelProps> = {}): WorkspaceTreePanelProps => ({
  unifiedTree: buildUnifiedWorkspaceTree(nodes, [], []), expandedNodes: {}, selectedDocumentId: null,
  selectedMemoryNodeId: null, activeDocId: null, activeDocEditTitle: '', openMenuKey: null, tablesEnabled: true,
  onToggleNodeExpanded: noop, onSetRowMenuOpen: noop, onSelectDocument: noop, onSelectMemoryNode: noop,
  onTogglePinNode: noop, onCreateSubpage: noop, onCreateSubtable: noop, onUploadSubfile: noop,
  onCreateSubExtension: noop, onDuplicateNode: noop, onMoveNode: noop, onRenameNode: noop,
  onArchiveNode: noop, renderUnindexedDocRow: () => null, ...o,
});
const baseMenuProps = (node: WorkspaceNode, o: Partial<WorkspaceNodeMenuItemsProps> = {}): WorkspaceNodeMenuItemsProps => ({
  node, canHaveChildren: canCreateChildUnderNode(node), canDup: node.node_kind === 'page', showChildren: true,
  canUp: false, canDown: false, tablesEnabled: true, extensionOptions: [SAMPLE_EXT], closeAnd: (fn) => fn,
  onTogglePinNode: noop, onCreateSubpage: noop, onCreateSubtable: noop, onUploadSubfile: noop,
  onCreateSubExtension: noop, onDuplicateNode: noop, onMoveNode: noop, onRenameNode: noop, onArchiveNode: noop, ...o,
});
function findByTestId(root: MiniNode, id: string): MiniNode | null {
  if (root.getAttribute('data-testid') === id) return root;
  for (const child of root.childNodes) { const hit = findByTestId(child, id); if (hit) return hit; }
  return null;
}
function clickTestId(root: MiniNode, id: string): void {
  const node = findByTestId(root, id);
  if (!node) throw new Error(`Missing testid: ${id}`);
  const rec = node as unknown as Record<string, unknown>;
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'));
  const onClick = key ? (rec[key] as Record<string, unknown>).onClick : null;
  if (typeof onClick !== 'function') throw new Error(`No onClick on ${id}`);
  (onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({ stopPropagation: noop, preventDefault: noop });
}

describe('workspace create-options API & 404 fallback', () => {
  beforeEach(() => vi.clearAllMocks());

  it('uses server create-options when available and preserves extension options', async () => {
    apiMocks.getWorkspaceCreateOptions.mockResolvedValueOnce(
      buildFallbackWorkspaceCreateOptions({ tablesEnabled: true, extensionOptions: [SAMPLE_EXT] }),
    );
    const res = await fetchWorkspaceCreateOptionsWithFallback('space-1', { tablesEnabled: true });
    expect(apiMocks.getWorkspaceCreateOptions).toHaveBeenCalledWith('space-1', undefined);
    expect(res.node_types.map((n) => `${n.group}:${n.create_mode}:${n.node_kind}`)).toEqual([
      'core:instant_page:page', 'core:instant_table:table', 'core:upload_file:file', 'extension:plugin_resource:whiteboard',
    ]);
    expect(res.page_templates.map((t) => t.id)).toEqual(['meeting-notes', 'project-spec', 'weekly-review', 'decision-log']);
  });

  it('gracefully falls back on 404 and respects core.tables flag', async () => {
    apiMocks.getWorkspaceCreateOptions.mockRejectedValueOnce(new ApiRequestError(404, 'not_found', 'Not Found'));
    const withTables = await fetchWorkspaceCreateOptionsWithFallback('space-1', { tablesEnabled: true });
    expect(withTables.node_types.map((n) => n.create_mode)).toEqual(['instant_page', 'instant_table', 'upload_file']);
    expect(withTables.page_templates.map((t) => t.id)).toEqual(['meeting-notes', 'project-spec', 'weekly-review', 'decision-log']);

    apiMocks.getWorkspaceCreateOptions.mockRejectedValueOnce(new ApiRequestError(404, 'not_found', 'Not Found'));
    const withoutTables = await fetchWorkspaceCreateOptionsWithFallback('space-1', { tablesEnabled: false });
    expect(withoutTables.node_types.map((n) => n.create_mode)).toEqual(['instant_page', 'upload_file']);
  });

  it('replaces default untitled page titles on template apply while preserving custom titles', () => {
    const decisionTpl = DEFAULT_WORKSPACE_PAGE_TEMPLATES.find((t) => t.id === 'decision-log')!;
    expect(isDefaultUntitledPageTitle('')).toBe(true);
    expect(isDefaultUntitledPageTitle('未命名文档')).toBe(true);
    expect(resolveTemplateTitle('未命名文档', decisionTpl)).toBe('决策记录');
    expect(resolveTemplateTitle('数据库选型评审', decisionTpl)).toBe('数据库选型评审');
  });
});

describe('WorkspaceCreateMenu, WorkspaceTreePanel & EmptyPageStarter UI', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: MiniNode | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    container = dom.container as unknown as MiniNode;
    root = createRoot(dom.container);
  });
  afterEach(async () => {
    if (root) { await act(async () => { root?.unmount(); }); root = null; }
    teardownDom?.(); teardownDom = null;
  });

  it('renders header type-picker options + separator + extension plugins and hides table when disabled', async () => {
    const opts = buildFallbackWorkspaceCreateOptions({ tablesEnabled: true, extensionOptions: [SAMPLE_EXT] }).node_types;
    const onCreatePage = vi.fn(); const onCreateTable = vi.fn(); const onUploadFile = vi.fn(); const onCreateExtension = vi.fn();
    const html = renderToStaticMarkup(<WorkspaceCreateMenu options={opts} canCreateTable onCreatePage={onCreatePage} onCreateTable={onCreateTable} onUploadFile={onUploadFile} onCreateExtension={onCreateExtension} />);
    expect(html).toContain('空白文档'); expect(html).toContain('多维表格'); expect(html).toContain('上传文件');
    expect(html).toContain('role="separator"'); expect(html).toContain('协作白板');
    expect(renderToStaticMarkup(<WorkspaceCreateMenu options={opts} canCreateTable={false} onCreatePage={noop} onCreateTable={noop} onUploadFile={noop} onCreateExtension={noop} />)).not.toContain('多维表格');

    await act(async () => {
      root?.render(<WorkspaceCreateMenu options={opts} canCreateTable onCreatePage={onCreatePage} onCreateTable={onCreateTable} onUploadFile={onUploadFile} onCreateExtension={onCreateExtension} />);
    });
    act(() => {
      clickTestId(container!, 'ws-create-opt-instant_page-page');
      clickTestId(container!, 'ws-create-opt-instant_table-table');
      clickTestId(container!, 'ws-create-opt-upload_file-file');
      clickTestId(container!, 'ws-create-opt-plugin_resource-whiteboard');
    });
    expect(onCreatePage).toHaveBeenCalledTimes(1); expect(onCreateTable).toHaveBeenCalledTimes(1);
    expect(onUploadFile).toHaveBeenCalledTimes(1); expect(onCreateExtension).toHaveBeenCalledWith(SAMPLE_EXT);
  });

  it('enforces hover + quick subpage and typed row menu sub-creation guards (blocked on file & virtual memory)', async () => {
    const pageNode = makeNode({ id: 'n-page', title_cache: '产品文档', position: 1000 });
    const tableNode = makeNode({ id: 'n-table', provider_plugin: 'core.tables', node_kind: 'table', target_uri: 'fdb://space-1/table/t-1', position: 1500 });
    const fileNode = makeNode({ id: 'n-file', node_kind: 'file', target_uri: 'fdb://space-1/file/f-1', title_cache: '附件.pdf', position: 2000 });
    const memDir = makeNode({ id: 'n-mem-dir', node_kind: MEMORY_PROJECTION_FOLDER_KIND, target_uri: 'fdb://space-1/memory-projection/memory', position: 3000 });
    const memFile = makeNode({ id: 'n-mem-file', node_kind: MEMORY_PROJECTION_FILE_KIND, target_uri: 'fdb://space-1/memory-projection/memory/MEMORY.md', title_cache: 'MEMORY.md', position: 4000 });
    const leafExt = makeNode({ id: 'n-leaf', provider_plugin: 'ext.leaf', node_kind: 'leaf' });
    const nodeTypes = [...buildFallbackWorkspaceCreateOptions({ tablesEnabled: true }).node_types, { ...SAMPLE_EXT, provider_plugin: 'ext.leaf', node_kind: 'leaf', supports_children: false }];

    expect(canCreateChildUnderNode(pageNode, nodeTypes)).toBe(true);
    expect(canCreateChildUnderNode(tableNode, nodeTypes)).toBe(true);
    expect(canCreateChildUnderNode(fileNode, nodeTypes)).toBe(false);
    expect(canCreateChildUnderNode(memDir, nodeTypes)).toBe(false);
    expect(canCreateChildUnderNode(memFile, nodeTypes)).toBe(false);
    expect(canCreateChildUnderNode(leafExt, nodeTypes)).toBe(false);

    const onCreateSubpage = vi.fn(); const onCreateSubtable = vi.fn(); const onUploadSubfile = vi.fn(); const onCreateSubExtension = vi.fn();
    const treeHtml = renderToStaticMarkup(<WorkspaceTreePanel {...baseTreeProps([pageNode, fileNode, memFile], { onCreateSubpage })} />);
    expect(treeHtml).toContain('ws-tree-quick-add-n-page');
    expect(treeHtml).not.toContain('ws-tree-quick-add-n-file');
    expect(treeHtml).not.toContain('ws-tree-quick-add-n-mem-file');

    await act(async () => { root?.render(<WorkspaceTreePanel {...baseTreeProps([pageNode, fileNode, memFile], { onCreateSubpage })} />); });
    act(() => clickTestId(container!, 'ws-tree-quick-add-n-page'));
    expect(onCreateSubpage).toHaveBeenCalledWith('n-page');

    const pageMenuHtml = renderToStaticMarkup(<WorkspaceNodeMenuItems {...baseMenuProps(pageNode)} />);
    expect(pageMenuHtml).toContain('新建子文档'); expect(pageMenuHtml).toContain('新建子多维表格');
    expect(pageMenuHtml).toContain('上传子文件'); expect(pageMenuHtml).toContain('新建子协作白板');
    expect(renderToStaticMarkup(<WorkspaceNodeMenuItems {...baseMenuProps(pageNode, { tablesEnabled: false })} />)).not.toContain('新建子多维表格');

    const fileMenuHtml = renderToStaticMarkup(<WorkspaceNodeMenuItems {...baseMenuProps(fileNode)} />);
    expect(fileMenuHtml).not.toContain('新建子文档'); expect(fileMenuHtml).not.toContain('新建子多维表格');
    expect(fileMenuHtml).not.toContain('上传子文件'); expect(fileMenuHtml).not.toContain('新建子协作白板');

    await act(async () => {
      root?.render(<WorkspaceNodeMenuItems {...baseMenuProps(pageNode, { onCreateSubpage, onCreateSubtable, onUploadSubfile, onCreateSubExtension })} />);
    });
    act(() => {
      clickTestId(container!, 'ws-row-menu-subpage-n-page');
      clickTestId(container!, 'ws-row-menu-subtable-n-page');
      clickTestId(container!, 'ws-row-menu-subfile-n-page');
      clickTestId(container!, 'ws-row-menu-subext-whiteboard-n-page');
    });
    expect(onCreateSubpage).toHaveBeenLastCalledWith('n-page');
    expect(onCreateSubtable).toHaveBeenCalledWith('n-page');
    expect(onUploadSubfile).toHaveBeenCalledWith('n-page');
    expect(onCreateSubExtension).toHaveBeenCalledWith(SAMPLE_EXT, 'n-page');
  });

  it('renders EmptyPageStarter 4 templates + actions and hides IME-safely on composition or typing', async () => {
    const onConvertToTable = vi.fn(); const onUploadFile = vi.fn();
    const html = renderToStaticMarkup(<EmptyPageStarter visible templates={DEFAULT_WORKSPACE_PAGE_TEMPLATES} tablesEnabled onApplyTemplate={noop} onConvertToTable={onConvertToTable} onUploadFile={onUploadFile} />);
    expect(html).toContain('会议纪要'); expect(html).toContain('方案规格'); expect(html).toContain('周报复盘'); expect(html).toContain('决策记录');
    expect(html).toContain('转为多维表格'); expect(html).toContain('上传文件');
    expect(renderToStaticMarkup(<EmptyPageStarter visible templates={DEFAULT_WORKSPACE_PAGE_TEMPLATES} tablesEnabled={false} onApplyTemplate={noop} onConvertToTable={onConvertToTable} />)).not.toContain('转为多维表格');

    let setText!: (s: string) => void; let setComposing!: (b: boolean) => void;
    const applied: Array<{ title: string; content: string }> = [];
    function Harness() {
      const [title, setTitle] = useState(DEFAULT_BLANK_PAGE_TITLE);
      const [content, setContent] = useState('');
      const [composing, setIsComposing] = useState(false);
      setText = setContent; setComposing = setIsComposing;
      const handleApply = (tpl: WorkspacePageTemplate) => {
        const nextTitle = resolveTemplateTitle(title, tpl);
        setTitle(nextTitle); setContent(tpl.content_markdown); applied.push({ title: nextTitle, content: tpl.content_markdown });
      };
      return <EmptyPageStarter visible={content.trim() === '' && !composing} templates={DEFAULT_WORKSPACE_PAGE_TEMPLATES} tablesEnabled onApplyTemplate={handleApply} onConvertToTable={onConvertToTable} onUploadFile={onUploadFile} />;
    }

    await act(async () => { root?.render(<Harness />); });
    expect(findByTestId(container!, 'empty-page-starter')).not.toBeNull();
    await act(async () => { setComposing(true); });
    expect(findByTestId(container!, 'empty-page-starter')).toBeNull();
    await act(async () => { setComposing(false); });
    expect(findByTestId(container!, 'empty-page-starter')).not.toBeNull();
    await act(async () => { setText('正文'); });
    expect(findByTestId(container!, 'empty-page-starter')).toBeNull();
    await act(async () => { setText(''); });
    act(() => {
      clickTestId(container!, 'empty-starter-convert-table');
      clickTestId(container!, 'empty-starter-upload-file');
      clickTestId(container!, 'empty-starter-template-decision-log');
    });
    expect(onConvertToTable).toHaveBeenCalledTimes(1); expect(onUploadFile).toHaveBeenCalledTimes(1);
    expect(findByTestId(container!, 'empty-page-starter')).toBeNull();
    expect(applied[0]).toMatchObject({ title: '决策记录' });
    expect(applied[0]?.content).toContain('## 决策背景');
  });

  it('useWorkspaceCreate handles instant blank page, table conversion, 409 reparenting, and extension errors', async () => {
    apiMocks.getWorkspaceCreateOptions.mockResolvedValue(buildFallbackWorkspaceCreateOptions({ tablesEnabled: true, extensionOptions: [SAMPLE_EXT] }));
    apiMocks.createKbDocument.mockResolvedValue(makeDoc({ id: 'doc-blank-1' }));
    apiMocks.createWorkspaceNode.mockResolvedValue(makeNode({ id: 'node-blank-1', parent_id: 'node-parent', target_uri: 'fdb://space-1/page/doc-blank-1', title_cache: DEFAULT_BLANK_PAGE_TITLE }));
    apiMocks.createTable.mockResolvedValue({ table: { id: 'tbl-1', org_id: 'org-1', space_id: 'space-1', name: '未命名数据表', description: '', record_count: 0, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }, fields: [], views: [] });
    apiMocks.deleteWorkspaceNode.mockResolvedValue({ deleted: true });

    const flushSave = vi.fn(async () => true); const reloadSpace = vi.fn(async () => {});
    const expandNode = vi.fn(); const onSelectDocument = vi.fn(); const onSelectTable = vi.fn(); const onEnterEditMode = vi.fn();
    let hookApi!: ReturnType<typeof useWorkspaceCreate>;
    function HookHarness() {
      hookApi = useWorkspaceCreate({
        effectiveSpaceId: 'space-1', tablesEnabled: true, pluginsVersion: 'core.tables:1',
        flushSave, reloadSpace, expandNode, expandFolder: noop, closePopovers: noop,
        onSelectDocument, onSelectTable, onEnterEditMode,
      });
      return null;
    }
    await act(async () => { root?.render(<HookHarness />); });
    expect(hookApi.extensionOptions).toHaveLength(1); expect(hookApi.pageTemplates).toHaveLength(4);

    await act(async () => { await hookApi.createInstantBlankPage('node-parent', null); });
    expect(apiMocks.createKbDocument).toHaveBeenCalledWith({ space_id: 'space-1', folder_id: null, title: DEFAULT_BLANK_PAGE_TITLE, content_md: '' });
    expect(expandNode).toHaveBeenCalledWith('node-parent'); expect(onEnterEditMode).toHaveBeenCalledTimes(1);
    expect(onSelectDocument).toHaveBeenCalledWith('doc-blank-1'); expect(hookApi.pendingFocusDocId).toBe('doc-blank-1');

    await act(async () => {
      await hookApi.convertBlankPageToTable(makeDoc({ id: 'doc-blank-1' }), makeNode({ id: 'node-blank-1', parent_id: 'node-parent' }));
    });
    expect(apiMocks.deleteWorkspaceNode).toHaveBeenCalledWith('node-blank-1');
    expect(onSelectDocument).toHaveBeenCalledWith(null); expect(onSelectTable).toHaveBeenCalledWith('tbl-1');

    apiMocks.createWorkspaceNode.mockRejectedValueOnce(new ApiRequestError(409, 'conflict', 'exists'));
    apiMocks.listWorkspaceNodes.mockResolvedValueOnce({ nodes: [makeNode({ id: 'node-tbl-1', provider_plugin: 'core.tables', node_kind: 'table', target_uri: 'fdb://space-1/table/tbl-1', title_cache: '未命名数据表' })] });
    apiMocks.updateWorkspaceNode.mockResolvedValueOnce(makeNode({ id: 'node-tbl-1', parent_id: 'node-parent', node_kind: 'table' }));
    await act(async () => { await hookApi.createInstantTable('node-parent'); });
    expect(apiMocks.updateWorkspaceNode).toHaveBeenCalledWith('node-tbl-1', { parent_id: 'node-parent', title_cache: '未命名数据表', icon: 'table-2' });

    apiMocks.createWorkspaceNode.mockRejectedValueOnce(new ApiRequestError(400, 'bad_request', 'plugin ext.whiteboard is disabled'));
    await act(async () => { await hookApi.createExtensionNode(SAMPLE_EXT, 'node-parent'); });
    expect(hookApi.createError).toContain('plugin ext.whiteboard is disabled');
    act(() => hookApi.dismissCreateError());
    expect(hookApi.createError).toBeNull();
  });
});
