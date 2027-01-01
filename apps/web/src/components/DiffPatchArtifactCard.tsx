import { useCallback, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FileCode2, PanelRightOpen } from 'lucide-react';
import './diff-patch-artifact-card.css';

export interface DiffPatchArtifactCardProps {
  path: string;
  diff: string;
  worktreeId?: string;
  language?: string;
  additions?: number;
  deletions?: number;
  defaultCollapsed?: boolean;
  collapseThreshold?: number;
  decisionStatus?: 'pending' | 'accepted' | 'rejected';
  onOpenPreview?: () => void;
}

type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context';

interface ParsedDiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

function parseUnifiedDiff(raw: string): {
  lines: ParsedDiffLine[];
  additions: number;
  deletions: number;
} {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const lines: ParsedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;
  let additions = 0;
  let deletions = 0;

  for (const text of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(text);
    if (hunkMatch) {
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      inHunk = true;
      lines.push({ kind: 'hunk', text, oldLine: null, newLine: null });
      continue;
    }

    if (
      text.startsWith('diff --git ') ||
      text.startsWith('index ') ||
      text.startsWith('--- ') ||
      text.startsWith('+++ ')
    ) {
      lines.push({ kind: 'meta', text, oldLine: null, newLine: null });
      continue;
    }

    if (text.startsWith('+')) {
      additions += 1;
      lines.push({
        kind: 'add',
        text,
        oldLine: null,
        newLine: inHunk ? newNum++ : null,
      });
      continue;
    }

    if (text.startsWith('-')) {
      deletions += 1;
      lines.push({
        kind: 'del',
        text,
        oldLine: inHunk ? oldNum++ : null,
        newLine: null,
      });
      continue;
    }

    lines.push({
      kind: 'context',
      text,
      oldLine: inHunk ? oldNum++ : null,
      newLine: inHunk ? newNum++ : null,
    });
  }

  return { lines, additions, deletions };
}

export function DiffPatchArtifactCard({
  path,
  diff,
  worktreeId,
  language,
  additions: explicitAdditions,
  deletions: explicitDeletions,
  defaultCollapsed,
  collapseThreshold = 24,
  decisionStatus,
  onOpenPreview,
}: DiffPatchArtifactCardProps) {
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const isLong = parsed.lines.length > collapseThreshold;
  const [collapsed, setCollapsed] = useState<boolean>(
    defaultCollapsed ?? isLong,
  );
  const [copied, setCopied] = useState(false);

  const additions = explicitAdditions ?? parsed.additions;
  const deletions = explicitDeletions ?? parsed.deletions;
  const visibleLines = collapsed
    ? parsed.lines.slice(0, collapseThreshold)
    : parsed.lines;

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard restrictions silently.
    }
  }, [diff]);

  return (
    <section className="diff-card" aria-label={`代码变更 ${path}`}>
      <header className="diff-card-header">
        <div className="diff-card-title-group">
          <FileCode2
            size={14}
            strokeWidth={1.75}
            className="diff-card-icon"
            aria-hidden="true"
          />
          <span className="diff-card-path selectable" title={path}>
            {path}
          </span>
          {worktreeId ? (
            <span className="diff-card-meta" title={`隔离工作区：${worktreeId}`}>
              {worktreeId}
            </span>
          ) : null}
          {language ? (
            <span className="diff-card-meta">{language}</span>
          ) : null}
          {decisionStatus === 'accepted' ? (
            <span className="diff-card-meta">已接受</span>
          ) : decisionStatus === 'rejected' ? (
            <span className="diff-card-meta">已拒绝</span>
          ) : null}
        </div>

        <div className="diff-card-actions">
          <span className="diff-card-stat is-add tabular-nums">
            +{additions}
          </span>
          <span className="diff-card-stat is-del tabular-nums">
            -{deletions}
          </span>

          {onOpenPreview ? (
            <button
              type="button"
              className="diff-card-icon-btn"
              onClick={onOpenPreview}
              aria-label="在右侧分屏预览并审批变更"
              title="在右侧分屏预览"
            >
              <PanelRightOpen size={13} strokeWidth={1.75} />
            </button>
          ) : null}

          <button
            type="button"
            className="diff-card-icon-btn"
            onClick={() => void handleCopy()}
            aria-label={copied ? '已复制变更内容' : '复制变更内容'}
            title={copied ? '已复制' : '复制变更内容'}
          >
            {copied ? (
              <Check size={13} strokeWidth={2} />
            ) : (
              <Copy size={13} strokeWidth={1.75} />
            )}
          </button>

          {isLong ? (
            <button
              type="button"
              className="diff-card-icon-btn"
              onClick={() => setCollapsed((prev) => !prev)}
              aria-label={collapsed ? '展开完整变更' : '折叠变更'}
              aria-expanded={!collapsed}
              title={collapsed ? '展开完整变更' : '折叠变更'}
            >
              {collapsed ? (
                <ChevronRight size={14} strokeWidth={1.75} />
              ) : (
                <ChevronDown size={14} strokeWidth={1.75} />
              )}
            </button>
          ) : null}
        </div>
      </header>

      <div className="diff-card-body selectable">
        {visibleLines.map((line, idx) => (
          <div key={idx} className={`diff-line is-${line.kind}`}>
            <span className="diff-line-no tabular-nums" aria-hidden="true">
              {line.oldLine ?? ''}
            </span>
            <span className="diff-line-no tabular-nums" aria-hidden="true">
              {line.newLine ?? ''}
            </span>
            <span className="diff-line-text">{line.text || ' '}</span>
          </div>
        ))}
      </div>

      {isLong ? (
        <button
          type="button"
          className="diff-card-expand-btn"
          onClick={() => setCollapsed((prev) => !prev)}
        >
          {collapsed ? (
            <span className="tabular-nums">
              展开其余 {parsed.lines.length - collapseThreshold} 行
            </span>
          ) : (
            <span>收起变更预览</span>
          )}
        </button>
      ) : null}
    </section>
  );
}
