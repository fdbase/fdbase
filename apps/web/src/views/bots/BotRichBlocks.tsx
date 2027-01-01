import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Cloud, Copy, FileCode2, Laptop,
} from 'lucide-react';
import {
  copyRichText,
  formatHarnessRoutingLabel,
  type DiffPatchBlock,
  type DiffPatchFileItem,
  type HarnessStatusBlock,
} from './botRichBlocksParser';

function harnessToneClass(routingMode: string): string {
  const norm = routingMode.trim().toLowerCase();
  if (norm === 'local_ready') return 'is-local';
  if (norm === 'fallback_to_cloud') return 'is-fallback';
  if (norm === 'local_unavailable') return 'is-unavailable';
  return 'is-cloud';
}

export function BotHarnessStatusCallout({ block }: { readonly block: HarnessStatusBlock }) {
  const tone = harnessToneClass(block.routing_mode);
  const badgeLabel = formatHarnessRoutingLabel(block.routing_mode);
  const metaParts = [block.harness, block.compute_node_id ? `@${block.compute_node_id}` : null]
    .filter((part): part is string => Boolean(part));

  return (
    <div className={`bots-harness-callout ${tone}`} role="status">
      <span className="bots-harness-callout-icon" aria-hidden="true">
        {tone === 'is-local' ? (
          <Laptop size={14} strokeWidth={1.75} />
        ) : tone === 'is-fallback' || tone === 'is-unavailable' ? (
          <AlertTriangle size={14} strokeWidth={1.75} />
        ) : (
          <Cloud size={14} strokeWidth={1.75} />
        )}
      </span>
      <span className="bots-harness-callout-msg">{block.message}</span>
      <span className="bots-harness-callout-badge">
        <span>{badgeLabel}</span>
        {metaParts.length > 0 ? (
          <span className="bots-harness-callout-meta">{metaParts.join(' · ')}</span>
        ) : null}
      </span>
    </div>
  );
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git ')) {
    return 'is-meta';
  }
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return 'is-ctx';
}

function DiffPatchFileRow({
  patch,
  defaultExpanded,
}: {
  readonly patch: DiffPatchFileItem;
  readonly defaultExpanded: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await copyRichText(patch.diff);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }, [patch.diff]);

  const lines = patch.diff.split(/\r?\n/);

  return (
    <div className="bots-diff-file">
      <div className="bots-diff-file-head">
        <button
          type="button"
          className="bots-diff-file-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <ChevronDown size={13} strokeWidth={1.75} className="bots-diff-chevron" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} strokeWidth={1.75} className="bots-diff-chevron" aria-hidden="true" />
          )}
          <FileCode2 size={13} strokeWidth={1.75} className="bots-diff-icon" aria-hidden="true" />
          <span className="bots-diff-path truncate" title={patch.path}>
            {patch.path}
          </span>
          <span className="bots-diff-stats tabular-nums">
            {patch.added > 0 ? <span className="bots-diff-added">+{patch.added}</span> : null}
            {patch.deleted > 0 ? <span className="bots-diff-deleted">-{patch.deleted}</span> : null}
          </span>
        </button>

        <button
          type="button"
          className={`bots-diff-copy-btn${copied ? ' is-copied' : ''}`}
          aria-label={copied ? '已复制补丁' : '复制补丁'}
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <Check size={12} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>

      {expanded ? (
        <pre className="bots-diff-code selectable">
          <code>
            {lines.map((line, idx) => (
              <span key={idx} className={`bots-diff-line ${classifyDiffLine(line)}`}>
                {line || ' '}
              </span>
            ))}
          </code>
        </pre>
      ) : null}
    </div>
  );
}

export function BotDiffPatchCard({ block }: { readonly block: DiffPatchBlock }) {
  const singleShort =
    block.patches.length === 1 && block.patches[0].diff.split(/\r?\n/).length <= 40;
  const headerMeta = [block.node_slug ? `@${block.node_slug}` : null, block.harness]
    .filter((item): item is string => Boolean(item))
    .join(' · ');

  return (
    <section className="bots-diff-card" aria-label="代码变更补丁">
      {block.summary || headerMeta ? (
        <div className="bots-diff-card-meta">
          <span className="bots-diff-card-summary truncate">
            {block.summary || `本机变更补丁（${block.patches.length} 个文件）`}
          </span>
          {headerMeta ? <span className="bots-diff-card-origin">{headerMeta}</span> : null}
        </div>
      ) : null}
      <div className="bots-diff-file-list">
        {block.patches.map((patch, idx) => (
          <DiffPatchFileRow
            key={`${patch.path}-${idx}`}
            patch={patch}
            defaultExpanded={singleShort && idx === 0}
          />
        ))}
      </div>
    </section>
  );
}

export function BotHarnessStatusList({
  blocks,
  keyPrefix,
}: {
  readonly blocks: readonly HarnessStatusBlock[];
  readonly keyPrefix: string;
}) {
  if (blocks.length === 0) return null;
  return (
    <div className="bots-rich-wrap">
      {blocks.map((block, idx) => (
        <BotHarnessStatusCallout key={`${keyPrefix}-harness-${idx}`} block={block} />
      ))}
    </div>
  );
}

export function BotDiffPatchList({
  blocks,
  keyPrefix,
}: {
  readonly blocks: readonly DiffPatchBlock[];
  readonly keyPrefix: string;
}) {
  if (blocks.length === 0) return null;
  return (
    <div className="bots-rich-wrap">
      {blocks.map((block, idx) => (
        <BotDiffPatchCard key={`${keyPrefix}-diff-${idx}`} block={block} />
      ))}
    </div>
  );
}
