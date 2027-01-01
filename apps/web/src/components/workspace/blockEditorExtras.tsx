import { ExternalLink, File, FileText, Link2, Table2 } from 'lucide-react';
import type { DocumentId, TableId } from '../../api/types';

export interface ParsedFdbEmbed { uri: string; kind: 'table' | 'file' | 'page' | 'media' | 'unknown'; resourceId: string; view?: string; title?: string; }
export interface WikiLinkPageOption { id: DocumentId; title: string; }

export function matchWikiLinkTrigger(textBeforeCaret: string): { query: string; startOffset: number } | null {
  const lineStart = textBeforeCaret.lastIndexOf('\n') + 1;
  const match = /\[\[([^\][\n]*)$/.exec(textBeforeCaret.slice(lineStart));
  return match ? { query: match[1] ?? '', startOffset: lineStart + match.index } : null;
}

function parseFdbUriTarget(uri: string): { kind: ParsedFdbEmbed['kind']; resourceId: string } {
  const segs = (uri.replace(/^fdb:\/\//i, '').split(/[?#]/)[0]?.replace(/\/+$/, '') ?? '').split('/').filter(Boolean);
  if (segs.length < 2) return { kind: 'unknown', resourceId: '' };
  const resourceId = segs[segs.length - 1] ?? '';
  const rk = (segs[segs.length - 2] ?? '').toLowerCase();
  const kind: ParsedFdbEmbed['kind'] =
    rk === 'table' || rk === 'tables' ? 'table' : rk === 'file' || rk === 'files' ? 'file'
      : rk === 'page' || rk === 'pages' || rk === 'doc' || rk === 'kb' ? 'page'
        : rk === 'photo' || rk === 'video' || rk === 'audio' || rk === 'whiteboard' ? 'media' : 'unknown';
  return { kind, resourceId };
}

export function extractFdbEmbedsFromMarkdown(markdown: string): ParsedFdbEmbed[] {
  const results: ParsedFdbEmbed[] = [];
  const regex = /```fdb-embed\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = regex.exec(markdown);
  while (match) {
    const body = (match[1] ?? '').trim();
    if (body.startsWith('{')) {
      try {
        const j = JSON.parse(body) as Record<string, unknown>;
        const sp = typeof j.space_id === 'string' ? j.space_id : 'default';
        const tid = typeof j.table_id === 'string' ? j.table_id : '';
        const pid = (typeof j.page_id === 'string' ? j.page_id : '') || (typeof j.document_id === 'string' ? j.document_id : '');
        const uri = (typeof j.uri === 'string' && j.uri) || (typeof j.source_uri === 'string' && j.source_uri)
          || (tid ? `fdb://${sp}/table/${tid}` : pid ? `fdb://${sp}/page/${pid}` : '');
        const u = parseFdbUriTarget(uri);
        const rk = typeof j.kind === 'string' ? j.kind.toLowerCase() : '';
        const kind: ParsedFdbEmbed['kind'] = rk === 'table' ? 'table' : rk === 'file' ? 'file' : rk === 'page' ? 'page' : u.kind;
        const resourceId = tid || pid || u.resourceId;
        if (uri || resourceId) {
          results.push({
            uri: uri || `fdb://${sp}/${kind}/${resourceId}`, kind, resourceId,
            view: typeof j.view_mode === 'string' ? j.view_mode : typeof j.view === 'string' ? j.view : undefined,
            title: typeof j.title === 'string' ? j.title : undefined,
          });
        }
        match = regex.exec(markdown); continue;
      } catch { /* fall through to YAML parsing */ }
    }
    const uri = /^uri:\s*(.+)$/m.exec(body)?.[1]?.trim() ?? '';
    if (uri) {
      const { kind, resourceId } = parseFdbUriTarget(uri);
      results.push({ uri, kind, resourceId, view: /^view:\s*(.+)$/m.exec(body)?.[1]?.trim(), title: /^title:\s*(.+)$/m.exec(body)?.[1]?.trim() });
    }
    match = regex.exec(markdown);
  }
  return results;
}

const PLACEHOLDER_IDS = new Set(['table_id', 'file_id', 'page_id', 'doc_id']);

export function EmbedResourceCard({
  embed, onOpenTable, onOpenDocument,
}: { embed: ParsedFdbEmbed; onOpenTable?: (tableId: TableId) => void; onOpenDocument?: (docId: DocumentId) => void }) {
  const isTable = embed.kind === 'table';
  const isPage = embed.kind === 'page';
  const isFile = embed.kind === 'file';
  const hasTarget = Boolean(embed.resourceId) && !PLACEHOLDER_IDS.has(embed.resourceId);
  const canOpenTable = isTable && Boolean(onOpenTable) && hasTarget;
  const canOpenDoc = (isPage || isFile) && Boolean(onOpenDocument) && hasTarget;
  const kindLabel = embed.title || (isTable ? `多维表格嵌入${embed.view ? ` · ${embed.view}` : ''}` : isFile ? '文件双面卡嵌入' : isPage ? '知识页面嵌入' : embed.kind === 'media' ? '多模态媒体嵌入' : '知识工作区嵌入');
  return (
    <div className="ws-embed-card" data-testid="web-fdb-embed-card">
      <div className="ws-embed-card-left">
        <span className="ws-embed-icon-box" aria-hidden="true">
          {isTable ? <Table2 size={15} strokeWidth={1.75} /> : isPage ? <FileText size={15} strokeWidth={1.75} /> : <File size={15} strokeWidth={1.75} />}
        </span>
        <div className="ws-embed-meta"><span className="ws-embed-title">{kindLabel}</span><span className="ws-embed-uri">{embed.uri}</span></div>
      </div>
      {canOpenTable || canOpenDoc ? (
        <button type="button" className="ws-block-chip-btn" onClick={() => canOpenTable ? onOpenTable?.(embed.resourceId as TableId) : onOpenDocument?.(embed.resourceId as DocumentId)}>
          <span>{isTable ? '打开表格' : isFile ? '打开文件' : '打开页面'}</span><ExternalLink size={12} strokeWidth={1.8} />
        </button>
      ) : null}
    </div>
  );
}

export function WikiLinkAutocompleteMenu({
  pages, activeIndex, onPick,
}: { pages: readonly WikiLinkPageOption[]; activeIndex: number; onPick: (page: WikiLinkPageOption) => void }) {
  return (
    <div className="ws-slash-menu" role="listbox" aria-label="双向链接页面补全" data-testid="web-wikilink-menu">
      <div className="ws-slash-header">链接空间文档</div>
      {pages.length === 0 ? <div className="ws-slash-header">无匹配页面</div> : pages.map((page, idx) => (
        <button key={page.id} type="button" role="option" aria-selected={idx === activeIndex} className={`ws-slash-item${idx === activeIndex ? ' is-active' : ''}`} onClick={() => onPick(page)}>
          <span className="ws-slash-item-icon" aria-hidden="true"><Link2 size={14} strokeWidth={1.8} /></span>
          <span className="ws-slash-item-text"><span className="ws-slash-item-title">{page.title}</span></span>
        </button>
      ))}
    </div>
  );
}
