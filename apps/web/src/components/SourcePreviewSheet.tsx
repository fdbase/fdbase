import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  Layers,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { RefineryJobStatus, SpaceId } from '../api/types';
import { useRefinery } from '../hooks/useRefinery';
import { Sheet } from '../primitives';
import './source-preview.css';

export interface SourcePreviewSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: SpaceId | null;
  sourceUri: string;
  title: string;
  fallbackContent?: string;
  highlightExcerpt?: string;
  initialChunkIndex?: number;
  onTriggerRefine?: () => Promise<void>;
  onOpenSource?: () => void;
}

type DualCardSide = 'refined' | 'original';
type CopyState = 'idle' | 'copied';

function refineryStatusLabel(status: RefineryJobStatus | null): string {
  switch (status) {
    case 'ready':
      return '已就绪';
    case 'processing':
      return '处理中';
    case 'queued':
      return '排队中';
    case 'failed':
      return '失败';
    default:
      return '未提炼';
  }
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value * 100));
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderHighlightedText(text: string, excerpt?: string): ReactNode {
  const needle = excerpt?.trim();
  if (!needle || needle.length < 2) {
    return text;
  }

  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const idx = lowerText.indexOf(lowerNeedle);
  if (idx === -1) {
    return text;
  }

  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + needle.length);
  const after = text.slice(idx + needle.length);
  return (
    <>
      {before}
      <mark className="source-highlight-mark">{match}</mark>
      {after}
    </>
  );
}

export function SourcePreviewSheet({
  open,
  onOpenChange,
  spaceId,
  sourceUri,
  title,
  fallbackContent,
  highlightExcerpt,
  initialChunkIndex,
  onTriggerRefine,
  onOpenSource,
}: SourcePreviewSheetProps) {
  const [activeSide, setActiveSide] = useState<DualCardSide>('refined');
  const [copyState, setCopyState] = useState<CopyState>('idle');

  const refinery = useRefinery({
    open,
    spaceId,
    sourceUri,
    initialChunkIndex,
    onTriggerRefine,
  });

  useEffect(() => {
    if (!open) {
      setActiveSide('refined');
      setCopyState('idle');
    }
  }, [open, sourceUri]);

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const doc = refinery.detail?.document ?? null;
  const activeChunk = refinery.activeChunk;
  const isBusy =
    refinery.phase.kind === 'loading' ||
    refinery.phase.kind === 'refining' ||
    refinery.phase.kind === 'reprocessing';

  const originalContentText = useMemo(() => {
    if (fallbackContent && fallbackContent.trim().length > 0) {
      return fallbackContent;
    }
    if (refinery.chunks.length > 0) {
      return refinery.chunks.map((c) => c.content).join('\n\n');
    }
    return '';
  }, [fallbackContent, refinery.chunks]);

  const handleCopyUri = useCallback(async () => {
    if (!sourceUri) return;
    try {
      await navigator.clipboard.writeText(sourceUri);
      setCopyState('copied');
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }, [sourceUri]);

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={onOpenChange}
      title="双面溯源卡片"
      description={title}
    >
      <div className="source-preview-root">
        {/* Dual-Side Card Segmented Switch */}
        <div
          className="source-dual-switch"
          role="tablist"
          aria-label="双面卡片视图切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSide === 'refined'}
            className={`source-dual-tab${activeSide === 'refined' ? ' is-active' : ''}`}
            onClick={() => setActiveSide('refined')}
          >
            <Layers size={13} strokeWidth={1.8} />
            <span>提炼视图</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSide === 'original'}
            className={`source-dual-tab${activeSide === 'original' ? ' is-active' : ''}`}
            onClick={() => setActiveSide('original')}
          >
            <FileText size={13} strokeWidth={1.8} />
            <span>原件视图</span>
          </button>
        </div>

        {activeSide === 'refined' ? (
          <>
            {/* Status & Actions Bar */}
            <div className="source-preview-meta-bar">
              <div className="source-preview-meta-left">
                <span className="source-status-pill">
                  <span
                    className={`source-status-dot${doc ? ` is-${doc.status}` : ''}`}
                    aria-hidden="true"
                  />
                  <span>{refineryStatusLabel(doc?.status ?? null)}</span>
                </span>
                {doc ? (
                  <span className="source-preview-counts tabular-nums">
                    {doc.page_count} 页 · {doc.chunk_count} 切片
                  </span>
                ) : null}
              </div>

              <div className="source-preview-actions">
                {onOpenSource ? (
                  <button
                    type="button"
                    className="source-action-btn"
                    onClick={onOpenSource}
                  >
                    <ExternalLink size={12} strokeWidth={1.85} />
                    <span>打开原文</span>
                  </button>
                ) : null}

                {doc ? (
                  <button
                    type="button"
                    className="source-action-btn"
                    disabled={isBusy}
                    onClick={() => void refinery.handleReprocess()}
                  >
                    <RefreshCw size={12} strokeWidth={1.85} />
                    <span>
                      {refinery.phase.kind === 'reprocessing'
                        ? '提炼中…'
                        : '重新提炼'}
                    </span>
                  </button>
                ) : onTriggerRefine ? (
                  <button
                    type="button"
                    className="source-action-btn is-primary"
                    disabled={isBusy || !spaceId}
                    onClick={() => void refinery.handleTriggerRefine()}
                  >
                    <Sparkles size={12} strokeWidth={1.85} />
                    <span>
                      {refinery.phase.kind === 'refining'
                        ? '提炼中…'
                        : '立即提炼切片'}
                    </span>
                  </button>
                ) : null}
              </div>
            </div>

            {refinery.phase.kind === 'error' ? (
              <div className="source-preview-error" role="alert">
                {refinery.phase.message}
              </div>
            ) : null}

            {doc?.error_message ? (
              <div className="source-preview-error" role="alert">
                提炼失败：{doc.error_message}
              </div>
            ) : null}

            {refinery.phase.kind === 'loading' && !doc ? (
              <div className="source-preview-status-hint" role="status">
                正在加载文档提炼与溯源切片…
              </div>
            ) : activeChunk ? (
              <>
                {/* Active Chunk Detail + Layout BBox Wireframe */}
                <section
                  className="source-chunk-detail"
                  aria-label="当前选中切片详情"
                >
                  <div className="source-chunk-detail-head">
                    <span className="source-chunk-heading-path">
                      {activeChunk.heading_path.length > 0
                        ? activeChunk.heading_path.join(' › ')
                        : `切片 #${activeChunk.chunk_index + 1}`}
                    </span>
                    <span className="source-chunk-badge tabular-nums">
                      第 {activeChunk.page_no} 页 · ~{activeChunk.token_estimate}{' '}
                      tokens
                    </span>
                  </div>

                  {activeChunk.bbox ? (
                    <div className="source-bbox-stage">
                      <span className="source-bbox-caption tabular-nums">
                        版面定位 · 第 {activeChunk.bbox.page} 页 (
                        {Math.round(clampPct(activeChunk.bbox.x))}%,{' '}
                        {Math.round(clampPct(activeChunk.bbox.y))}%)
                      </span>
                      <div
                        className="source-bbox-page"
                        aria-label="文档版面 BBox 定位预览"
                      >
                        <div
                          className="source-bbox-highlight"
                          style={{
                            left: `${clampPct(activeChunk.bbox.x)}%`,
                            top: `${clampPct(activeChunk.bbox.y)}%`,
                            width: `${clampPct(activeChunk.bbox.w)}%`,
                            height: `${clampPct(activeChunk.bbox.h)}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : null}

                  <p className="source-chunk-text">
                    {renderHighlightedText(
                      activeChunk.content,
                      highlightExcerpt,
                    )}
                  </p>
                </section>

                {/* Chunk Selector List */}
                <section
                  className="source-chunk-list-section"
                  aria-label="切片列表"
                >
                  <span className="source-section-title tabular-nums">
                    全部切片（{refinery.chunks.length}）
                  </span>
                  <div className="source-chunk-list">
                    {refinery.chunks.map((chunk, idx) => {
                      const selected = idx === refinery.selectedChunkIndex;
                      const breadcrumb =
                        chunk.heading_path.length > 0
                          ? chunk.heading_path.join(' › ')
                          : `切片 #${chunk.chunk_index + 1}`;
                      return (
                        <button
                          key={chunk.id}
                          type="button"
                          className={`source-chunk-row${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() => refinery.setSelectedChunkIndex(idx)}
                        >
                          <span className="source-chunk-row-top">
                            <span className="source-chunk-row-path">
                              {breadcrumb}
                            </span>
                            <span className="source-chunk-row-meta tabular-nums">
                              第 {chunk.page_no} 页 · {chunk.token_estimate} tok
                            </span>
                          </span>
                          <span className="source-chunk-row-snippet">
                            {chunk.content}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              </>
            ) : (
              <section
                className="source-chunk-detail"
                aria-label="原文摘录预览"
              >
                <div className="source-chunk-detail-head">
                  <span className="source-chunk-heading-path">
                    <Layers size={12} strokeWidth={1.75} aria-hidden="true" />{' '}
                    尚未生成结构化切片
                  </span>
                </div>
                {fallbackContent && fallbackContent.trim().length > 0 ? (
                  <p className="source-chunk-text">
                    {renderHighlightedText(fallbackContent, highlightExcerpt)}
                  </p>
                ) : (
                  <div className="source-preview-status-hint">
                    该文档尚未执行提炼切片，点击上方「立即提炼切片」即可生成带章节路径与版面定位的溯源片段。
                  </div>
                )}
              </section>
            )}
          </>
        ) : (
          /* Original Source Side */
          <>
            <section
              className="source-original-card"
              aria-label="原件门牌与元数据"
            >
              <div className="source-uri-row">
                <div className="source-uri-info">
                  <span className="source-original-label">fdb:// 溯源门牌</span>
                  <code className="source-uri-code selectable">
                    {sourceUri || '—'}
                  </code>
                </div>
                <div className="source-preview-actions">
                  <button
                    type="button"
                    className="source-action-btn"
                    disabled={!sourceUri}
                    onClick={() => void handleCopyUri()}
                  >
                    {copyState === 'copied' ? (
                      <Check size={12} strokeWidth={2} />
                    ) : (
                      <Copy size={12} strokeWidth={1.8} />
                    )}
                    <span>{copyState === 'copied' ? '已复制' : '复制 URI'}</span>
                  </button>
                  {onOpenSource ? (
                    <button
                      type="button"
                      className="source-action-btn is-primary"
                      onClick={onOpenSource}
                    >
                      <ExternalLink size={12} strokeWidth={1.85} />
                      <span>打开原件</span>
                    </button>
                  ) : null}
                </div>
              </div>

              <dl className="source-meta-grid">
                <div className="source-meta-item">
                  <dt className="source-meta-key">文档标题</dt>
                  <dd className="source-meta-val">{doc?.title || title}</dd>
                </div>
                <div className="source-meta-item">
                  <dt className="source-meta-key">文件名</dt>
                  <dd className="source-meta-val source-meta-mono">
                    {doc?.filename || '—'}
                  </dd>
                </div>
                <div className="source-meta-item">
                  <dt className="source-meta-key">MIME 类型</dt>
                  <dd className="source-meta-val source-meta-mono">
                    {doc?.mime_type || 'text/markdown'}
                  </dd>
                </div>
                <div className="source-meta-item">
                  <dt className="source-meta-key">原件体积</dt>
                  <dd className="source-meta-val tabular-nums">
                    {doc ? formatBytes(doc.size_bytes) : '—'}
                  </dd>
                </div>
                <div className="source-meta-item">
                  <dt className="source-meta-key">解析引擎</dt>
                  <dd className="source-meta-val source-meta-mono">
                    {doc?.parser_kind || 'builtin'}
                  </dd>
                </div>
                <div className="source-meta-item">
                  <dt className="source-meta-key">内容摘要</dt>
                  <dd className="source-meta-val source-meta-mono">
                    {doc?.content_sha256 ? doc.content_sha256.slice(0, 12) : '—'}
                  </dd>
                </div>
              </dl>
            </section>

            <section className="source-original-card" aria-label="原件正文内容">
              <div className="source-chunk-detail-head">
                <span className="source-chunk-heading-path">原件文本内容</span>
                {doc ? (
                  <span className="source-chunk-badge tabular-nums">
                    {doc.page_count} 页 · {doc.chunk_count} 切片
                  </span>
                ) : null}
              </div>
              {originalContentText ? (
                <pre className="source-original-pre selectable">
                  {originalContentText}
                </pre>
              ) : (
                <div className="source-preview-status-hint">
                  暂未加载到原件纯文本内容，可点击上方「打开原件」查看完整文件。
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Sheet>
  );
}
