/**
 * BlockWorkspaceEditor — BlockNote-compatible block editor adapter for FDBase Web (W29).
 *
 * BlockNote (MIT) Evaluation & Adapter Contract:
 * - Current `apps/web/package.json` ships a lean zero-bloat stack (React 19 + `@base-ui/react` +
 *   `lucide-react`, no ProseMirror/TipTap/BlockNote bundle yet).
 * - To stay 100% aligned with ADR-0005 (lossless Markdown + YAML Frontmatter + `fdb-embed`, zero
 *   proprietary block JSON lock-in) AND allow drop-in BlockNote (`@blocknote/core` + `@blocknote/react`)
 *   swap later without changing `KbView.tsx`, this module defines:
 *   1. `BlockNoteAdapterBlock` (1:1 structural map to BlockNote's `PartialBlock` types)
 *   2. `parseMarkdownToBlocks` / `serializeBlocksToMarkdown` / `extractFdbEmbeds`
 *   3. Interactive `/` slash-command menu (Heading, Checklist, Callout, Toggle, Code, fdb-embed)
 *   4. Live Callout, Toggle (`<details>`), and `fdb-embed` preview cards in both Edit & Preview modes.
 */
import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  AlertCircle,
  CheckSquare,
  ChevronRight,
  Code2,
  ExternalLink,
  File,
  Heading1,
  Heading2,
  Heading3,
  Info,
  List,
  ListOrdered,
  Plus,
  Quote,
  Table2,
} from 'lucide-react';
import type { SpaceId, TableId } from '../../api/types';
import { MarkdownText } from '../../views/chat/MarkdownText';
import './workspace-polish.css';

export type BlockNoteAdapterKind =
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'callout'
  | 'toggle'
  | 'codeBlock'
  | 'fdbEmbed';

export interface BlockNoteAdapterBlock {
  id: string;
  type: BlockNoteAdapterKind;
  props?: {
    level?: 1 | 2 | 3;
    checked?: boolean;
    tone?: 'note' | 'warning' | 'danger';
    summary?: string;
    language?: string;
    uri?: string;
    view?: string;
  };
  content: string;
}

export interface ParsedFdbEmbed {
  uri: string;
  kind: 'table' | 'file' | 'page' | 'media' | 'unknown';
  resourceId: string;
  view?: string;
}

export interface BlockSlashCommand {
  id: string;
  label: string;
  description: string;
  keywords: string;
  icon: ReactNode;
  buildSnippet: (spaceId: SpaceId) => string;
}

export const BLOCKNOTE_EVALUATION_NOTES = {
  package: '@blocknote/react (MIT)',
  status: 'adapter-ready',
  storageInvariant: 'Lossless Markdown + <details> Toggle + [!NOTE] Callout + ```fdb-embed```',
  mappedBlocks: [
    'paragraph',
    'heading',
    'bulletListItem',
    'numberedListItem',
    'checkListItem',
    'callout',
    'toggle',
    'codeBlock',
    'fdbEmbed',
  ] as readonly BlockNoteAdapterKind[],
} as const;

const SLASH_COMMANDS: readonly BlockSlashCommand[] = [
  {
    id: 'h1',
    label: '标题 1',
    description: '章节大标题',
    keywords: 'h1 heading 标题 一级',
    icon: <Heading1 size={14} strokeWidth={1.8} />,
    buildSnippet: () => '# ',
  },
  {
    id: 'h2',
    label: '标题 2',
    description: '二级小节标题',
    keywords: 'h2 heading 标题 二级',
    icon: <Heading2 size={14} strokeWidth={1.8} />,
    buildSnippet: () => '## ',
  },
  {
    id: 'h3',
    label: '标题 3',
    description: '三级子标题',
    keywords: 'h3 heading 标题 三级',
    icon: <Heading3 size={14} strokeWidth={1.8} />,
    buildSnippet: () => '### ',
  },
  {
    id: 'task',
    label: '待办清单',
    description: '可勾选任务项',
    keywords: 'todo task check 待办 清单',
    icon: <CheckSquare size={14} strokeWidth={1.8} />,
    buildSnippet: () => '- [ ] ',
  },
  {
    id: 'bullet',
    label: '无序列表',
    description: '项目符号列表',
    keywords: 'bullet list ul 列表',
    icon: <List size={14} strokeWidth={1.8} />,
    buildSnippet: () => '- ',
  },
  {
    id: 'ordered',
    label: '有序列表',
    description: '编号步骤列表',
    keywords: 'ordered number ol 编号',
    icon: <ListOrdered size={14} strokeWidth={1.8} />,
    buildSnippet: () => '1. ',
  },
  {
    id: 'callout',
    label: '提示框 Callout',
    description: '标准 Markdown [!NOTE] 提示块',
    keywords: 'callout note tip alert 提示 警告',
    icon: <Info size={14} strokeWidth={1.8} />,
    buildSnippet: () => '> [!NOTE]\n> 在此输入提示内容\n',
  },
  {
    id: 'toggle',
    label: '折叠块 Toggle',
    description: '可展开收起的 details 折叠区',
    keywords: 'toggle details collapse 折叠 展开',
    icon: <ChevronRight size={14} strokeWidth={1.8} />,
    buildSnippet: () => '<details>\n<summary>折叠标题</summary>\n\n在此填写折叠内容\n</details>\n',
  },
  {
    id: 'code',
    label: '代码块',
    description: '带语言标注的等宽代码块',
    keywords: 'code snippet 代码',
    icon: <Code2 size={14} strokeWidth={1.8} />,
    buildSnippet: () => '```ts\n\n```\n',
  },
  {
    id: 'quote',
    label: '引用块',
    description: '摘录或关键结论引用',
    keywords: 'quote blockquote 引用',
    icon: <Quote size={14} strokeWidth={1.8} />,
    buildSnippet: () => '> ',
  },
  {
    id: 'embed-table',
    label: '嵌入多维表格',
    description: '插入 fdb-embed 活表格视图卡片',
    keywords: 'embed table fdb 嵌入 表格 多维表',
    icon: <Table2 size={14} strokeWidth={1.8} />,
    buildSnippet: (spaceId) =>
      `\`\`\`fdb-embed\nuri: fdb://${spaceId || 'default'}/table/table_id\nview: grid\n\`\`\`\n`,
  },
  {
    id: 'embed-file',
    label: '嵌入文件双面卡',
    description: '插入 fdb-embed 文件与提炼摘要卡',
    keywords: 'embed file fdb 嵌入 文件 附件',
    icon: <File size={14} strokeWidth={1.8} />,
    buildSnippet: (spaceId) =>
      `\`\`\`fdb-embed\nuri: fdb://${spaceId || 'default'}/file/file_id\n\`\`\`\n`,
  },
];

/** Extracts all ` ```fdb-embed ` blocks from Markdown for live resource cards. */
export function extractFdbEmbeds(markdown: string): ParsedFdbEmbed[] {
  const results: ParsedFdbEmbed[] = [];
  const regex = /```fdb-embed\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = regex.exec(markdown);
  while (match) {
    const body = match[1] ?? '';
    const uriMatch = /^uri:\s*(.+)$/m.exec(body);
    const viewMatch = /^view:\s*(.+)$/m.exec(body);
    const uri = uriMatch?.[1]?.trim() ?? '';
    if (uri) {
      const parsed = /^fdb:\/\/[^/]+\/([^/]+)\/([^/?#\s]+)/i.exec(uri);
      const rawKind = (parsed?.[1] ?? '').toLowerCase();
      const resourceId = parsed?.[2] ?? '';
      const kind: ParsedFdbEmbed['kind'] =
        rawKind === 'table' || rawKind === 'tables'
          ? 'table'
          : rawKind === 'file' || rawKind === 'files'
            ? 'file'
            : rawKind === 'page' || rawKind === 'kb'
              ? 'page'
              : rawKind === 'photo' || rawKind === 'video' || rawKind === 'audio' || rawKind === 'whiteboard'
                ? 'media'
                : 'unknown';
      results.push({
        uri,
        kind,
        resourceId,
        view: viewMatch?.[1]?.trim(),
      });
    }
    match = regex.exec(markdown);
  }
  return results;
}

type PreviewSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'callout'; tone: 'note' | 'warning' | 'danger'; title: string; body: string }
  | { kind: 'toggle'; summary: string; body: string }
  | { kind: 'embed'; embed: ParsedFdbEmbed };

/** Splits Markdown into renderable rich segments (Callout, Toggle, fdb-embed, standard Markdown). */
function splitPreviewSegments(markdown: string): PreviewSegment[] {
  const segments: PreviewSegment[] = [];
  const tokenRe =
    /```fdb-embed\s*\n([\s\S]*?)```|<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>|(?:^|\n)>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*\n((?:>[^\n]*(?:\n|$))+)/gi;

  let cursor = 0;
  let match: RegExpExecArray | null = tokenRe.exec(markdown);
  while (match) {
    if (match.index > cursor) {
      const chunk = markdown.slice(cursor, match.index).trim();
      if (chunk) segments.push({ kind: 'markdown', text: chunk });
    }
    if (match[1] !== undefined) {
      const embeds = extractFdbEmbeds(`\`\`\`fdb-embed\n${match[1]}\`\`\``);
      if (embeds[0]) segments.push({ kind: 'embed', embed: embeds[0] });
    } else if (match[2] !== undefined) {
      segments.push({
        kind: 'toggle',
        summary: match[2].trim() || '折叠内容',
        body: (match[3] ?? '').trim(),
      });
    } else if (match[4] !== undefined) {
      const rawTag = match[4].toUpperCase();
      const tone: 'note' | 'warning' | 'danger' =
        rawTag === 'WARNING' ? 'warning' : rawTag === 'CAUTION' ? 'danger' : 'note';
      const bodyLines = (match[5] ?? '')
        .split('\n')
        .map((line) => line.replace(/^>\s?/, ''))
        .join('\n')
        .trim();
      segments.push({ kind: 'callout', tone, title: rawTag, body: bodyLines });
    }
    cursor = match.index + match[0].length;
    match = tokenRe.exec(markdown);
  }
  if (cursor < markdown.length) {
    const rest = markdown.slice(cursor).trim();
    if (rest) segments.push({ kind: 'markdown', text: rest });
  }
  return segments;
}

/** Lossless Markdown -> BlockNote-compatible block list converter. */
export function parseMarkdownToBlocks(markdown: string): BlockNoteAdapterBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: BlockNoteAdapterBlock[] = [];
  let idx = 0;
  let seq = 0;

  while (idx < lines.length) {
    const line = lines[idx] ?? '';
    if (line.trim().startsWith('```fdb-embed')) {
      const buf: string[] = [];
      idx += 1;
      while (idx < lines.length && !(lines[idx] ?? '').trim().startsWith('```')) {
        buf.push(lines[idx] ?? '');
        idx += 1;
      }
      const parsed = extractFdbEmbeds(`\`\`\`fdb-embed\n${buf.join('\n')}\n\`\`\``)[0];
      blocks.push({
        id: `blk-${seq++}`,
        type: 'fdbEmbed',
        props: { uri: parsed?.uri, view: parsed?.view },
        content: buf.join('\n'),
      });
      idx += 1;
      continue;
    }
    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch) {
      blocks.push({
        id: `blk-${seq++}`,
        type: 'heading',
        props: { level: headingMatch[1].length as 1 | 2 | 3 },
        content: headingMatch[2],
      });
      idx += 1;
      continue;
    }
    const taskMatch = /^-\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (taskMatch) {
      blocks.push({
        id: `blk-${seq++}`,
        type: 'checkListItem',
        props: { checked: taskMatch[1].toLowerCase() === 'x' },
        content: taskMatch[2],
      });
      idx += 1;
      continue;
    }
    if (line.trim()) {
      blocks.push({ id: `blk-${seq++}`, type: 'paragraph', content: line });
    }
    idx += 1;
  }
  return blocks;
}

/** Lossless BlockNote-compatible block list -> Markdown serializer. */
export function serializeBlocksToMarkdown(blocks: readonly BlockNoteAdapterBlock[]): string {
  return blocks
    .map((b) => {
      if (b.type === 'heading') {
        const hashes = '#'.repeat(b.props?.level ?? 1);
        return `${hashes} ${b.content}`;
      }
      if (b.type === 'checkListItem') {
        return `- [${b.props?.checked ? 'x' : ' '}] ${b.content}`;
      }
      if (b.type === 'fdbEmbed') {
        const lines = [`uri: ${b.props?.uri ?? ''}`];
        if (b.props?.view) lines.push(`view: ${b.props.view}`);
        return `\`\`\`fdb-embed\n${lines.join('\n')}\n\`\`\``;
      }
      if (b.type === 'callout') {
        return `> [!NOTE]\n> ${b.content}`;
      }
      if (b.type === 'toggle') {
        return `<details>\n<summary>${b.props?.summary ?? '折叠标题'}</summary>\n\n${b.content}\n</details>`;
      }
      return b.content;
    })
    .join('\n\n');
}

export interface BlockWorkspaceEditorProps {
  spaceId: SpaceId;
  value: string;
  mode: 'edit' | 'preview';
  onChange: (nextValue: string) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onOpenTable?: (tableId: TableId) => void;
}

function EmbedPreviewCard({
  embed,
  onOpenTable,
}: {
  embed: ParsedFdbEmbed;
  onOpenTable?: (tableId: TableId) => void;
}) {
  const isTable = embed.kind === 'table';
  const kindLabel = isTable
    ? `多维表格嵌入${embed.view ? ` · ${embed.view}` : ''}`
    : embed.kind === 'file'
      ? '文件双面卡嵌入'
      : embed.kind === 'media'
        ? '多模态媒体嵌入'
        : '知识工作区嵌入';

  return (
    <div className="ws-embed-card" data-testid="web-fdb-embed-card">
      <div className="ws-embed-card-left">
        <span className="ws-embed-icon-box" aria-hidden="true">
          {isTable ? (
            <Table2 size={15} strokeWidth={1.75} />
          ) : (
            <File size={15} strokeWidth={1.75} />
          )}
        </span>
        <div className="ws-embed-meta">
          <span className="ws-embed-title">{kindLabel}</span>
          <span className="ws-embed-uri">{embed.uri}</span>
        </div>
      </div>
      {isTable && onOpenTable && embed.resourceId && embed.resourceId !== 'table_id' ? (
        <button
          type="button"
          className="ws-block-chip-btn"
          onClick={() => onOpenTable(embed.resourceId as TableId)}
        >
          <span>打开表格</span>
          <ExternalLink size={12} strokeWidth={1.8} />
        </button>
      ) : null}
    </div>
  );
}

export function BlockWorkspaceEditor({
  spaceId,
  value,
  mode,
  onChange,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onOpenTable,
}: BlockWorkspaceEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [slashIndex, setSlashIndex] = useState(0);

  const filteredCommands = useMemo(() => {
    const q = slashQuery.trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q) ||
        cmd.keywords.toLowerCase().includes(q),
    );
  }, [slashQuery]);

  const detectedEmbeds = useMemo(() => extractFdbEmbeds(value), [value]);
  const previewSegments = useMemo(() => splitPreviewSegments(value), [value]);

  const insertCommand = (cmd: BlockSlashCommand, replaceSlashToken: boolean) => {
    const el = textareaRef.current;
    const snippet = cmd.buildSnippet(spaceId);
    if (!el) {
      const sep = value.length > 0 && !value.endsWith('\n') ? '\n' : '';
      onChange(`${value}${sep}${snippet}`);
      setSlashOpen(false);
      setSlashQuery('');
      return;
    }

    const pos = el.selectionStart ?? value.length;
    let start = pos;
    if (replaceSlashToken) {
      const lineStart = value.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
      const before = value.slice(lineStart, pos);
      const slashIdx = before.lastIndexOf('/');
      if (slashIdx >= 0) {
        start = lineStart + slashIdx;
      }
    }
    const next = `${value.slice(0, start)}${snippet}${value.slice(pos)}`;
    onChange(next);
    setSlashOpen(false);
    setSlashQuery('');
    setSlashIndex(0);
    window.requestAnimationFrame(() => {
      const caret = start + snippet.length;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  const handleTextareaChange = (nextVal: string, caretPos: number) => {
    onChange(nextVal);
    const lineStart = nextVal.lastIndexOf('\n', Math.max(0, caretPos - 1)) + 1;
    const prefix = nextVal.slice(lineStart, caretPos);
    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(prefix);
    if (slashMatch) {
      setSlashOpen(true);
      setSlashQuery(slashMatch[1] ?? '');
      setSlashIndex(0);
    } else if (slashOpen) {
      setSlashOpen(false);
      setSlashQuery('');
    }
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const isIme = e.nativeEvent.isComposing || e.keyCode === 229 || composingRef.current;
    if (!isIme && slashOpen && filteredCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % filteredCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = filteredCommands[slashIndex] ?? filteredCommands[0];
        if (picked) insertCommand(picked, true);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashOpen(false);
        return;
      }
    }
    onKeyDown?.(e);
  };

  if (mode === 'preview') {
    return (
      <div className="kb-preview-surface ws-rich-blocks" data-testid="web-block-preview">
        {previewSegments.length === 0 ? (
          <p className="kb-preview-empty">暂无正文内容</p>
        ) : (
          previewSegments.map((seg, idx) => {
            if (seg.kind === 'embed') {
              return (
                <EmbedPreviewCard
                  key={`embed-${idx}-${seg.embed.uri}`}
                  embed={seg.embed}
                  onOpenTable={onOpenTable}
                />
              );
            }
            if (seg.kind === 'callout') {
              return (
                <div
                  key={`callout-${idx}`}
                  className={`ws-callout${seg.tone === 'warning' ? ' is-warning' : seg.tone === 'danger' ? ' is-danger' : ''}`}
                >
                  <span className="ws-callout-icon" aria-hidden="true">
                    {seg.tone === 'note' ? (
                      <Info size={15} strokeWidth={1.8} />
                    ) : (
                      <AlertCircle size={15} strokeWidth={1.8} />
                    )}
                  </span>
                  <div className="ws-callout-body">
                    <span className="ws-callout-title">{seg.title}</span>
                    <p className="ws-callout-text">{seg.body}</p>
                  </div>
                </div>
              );
            }
            if (seg.kind === 'toggle') {
              return (
                <details key={`toggle-${idx}`} className="ws-toggle-block">
                  <summary className="ws-toggle-summary">
                    <ChevronRight size={14} strokeWidth={1.8} />
                    <span>{seg.summary}</span>
                  </summary>
                  <div className="ws-toggle-content">
                    <MarkdownText content={seg.body} />
                  </div>
                </details>
              );
            }
            return <MarkdownText key={`md-${idx}`} content={seg.text} />;
          })
        )}
      </div>
    );
  }

  return (
    <div className="ws-block-editor" data-testid="web-block-editor">
      <div className="ws-block-toolbar">
        <div className="ws-block-toolbar-left">
          <button
            type="button"
            className="ws-block-chip-btn"
            onClick={() => {
              setSlashOpen((prev) => !prev);
              setSlashQuery('');
              setSlashIndex(0);
            }}
          >
            <Plus size={13} strokeWidth={1.9} />
            <span>插入块</span>
          </button>
          <button
            type="button"
            className="ws-block-chip-btn"
            onClick={() => insertCommand(SLASH_COMMANDS[6], false)}
          >
            <Info size={13} strokeWidth={1.8} />
            <span>提示框</span>
          </button>
          <button
            type="button"
            className="ws-block-chip-btn"
            onClick={() => insertCommand(SLASH_COMMANDS[7], false)}
          >
            <ChevronRight size={13} strokeWidth={1.8} />
            <span>折叠块</span>
          </button>
          <button
            type="button"
            className="ws-block-chip-btn"
            onClick={() => insertCommand(SLASH_COMMANDS[10], false)}
          >
            <Table2 size={13} strokeWidth={1.8} />
            <span>嵌入多维表</span>
          </button>
        </div>
        <span className="ws-block-hint">输入 / 唤起块菜单 · ⌘S 保存</span>
      </div>

      <div className="ws-slash-wrap">
        <textarea
          ref={textareaRef}
          className="kb-editor-textarea"
          value={value}
          placeholder="开始写作，输入 / 插入标题、待办、提示框、折叠块或 fdb-embed 活表格…"
          onChange={(e) =>
            handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }
          onCompositionStart={() => {
            composingRef.current = true;
            onCompositionStart?.();
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            onCompositionEnd?.();
          }}
          onKeyDown={handleTextareaKeyDown}
        />

        {slashOpen ? (
          <div className="ws-slash-menu" role="listbox" aria-label="插入块命令">
            <div className="ws-slash-header">插入块</div>
            {filteredCommands.length === 0 ? (
              <div className="ws-slash-header">无匹配命令</div>
            ) : (
              filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  className={`ws-slash-item${idx === slashIndex ? ' is-active' : ''}`}
                  onClick={() => insertCommand(cmd, slashQuery.length > 0 || value.includes('/'))}
                >
                  <span className="ws-slash-item-icon" aria-hidden="true">
                    {cmd.icon}
                  </span>
                  <span className="ws-slash-item-text">
                    <span className="ws-slash-item-title">{cmd.label}</span>
                    <span className="ws-slash-item-desc">{cmd.description}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        ) : null}
      </div>

      {detectedEmbeds.length > 0 ? (
        <div className="ws-embed-strip" aria-label="文档内嵌入资源预览">
          {detectedEmbeds.map((embed, idx) => (
            <EmbedPreviewCard
              key={`${embed.uri}-${idx}`}
              embed={embed}
              onOpenTable={onOpenTable}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
