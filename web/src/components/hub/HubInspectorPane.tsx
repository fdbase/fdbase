import {
  BookOpen,
  Code2,
  ExternalLink,
  FileDiff,
  FileText,
  Link2,
  RefreshCw,
  X,
} from "lucide-react";
import { Suspense, lazy, memo, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import type { ToolDiffInspectPayload } from "@/components/hub/ToolCallTimeline";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown-code";
import { type FdbNavigateHandler, parseFdbUri } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";

const LazyHighlightedCodeBlock = lazy(() => import("@/lib/markdown-code"));
const LazyArtifactCodeBlock = lazy(() => import("@/lib/markdown-artifact"));
const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

export type HubInspectorTarget =
  | { kind: "artifact"; payload: MarkdownArtifactOpenPayload }
  | { kind: "diff"; payload: ToolDiffInspectPayload }
  | { kind: "source"; source: ToneCitationSource; spaceSlug: string };

export interface HubInspectorPaneProps {
  target: HubInspectorTarget;
  locale: "zh" | "en";
  onClose: () => void;
  onNavigateUri?: FdbNavigateHandler;
  onOpenCollab?: (uri: string, title?: string) => void;
}

function isTextFilePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return /\.(md|markdown|txt|csv|tsv|json|yaml|yml|toml|ini|ts|tsx|js|jsx|go|py|rs|sql|sh|html|css|xml|log)$/i.test(
    lower,
  );
}

function isImageFilePath(relPath: string): boolean {
  return /\.(png|jpg|jpeg|webp|gif|svg)$/i.test(relPath.toLowerCase());
}

function isPdfFilePath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(".pdf");
}

function findSnippetLine(lines: string[], snippet: string): number {
  const clean = snippet.trim().toLowerCase();
  if (!clean) return -1;
  const firstLine = clean.split(/\r?\n/)[0]?.trim() ?? "";
  const candidates = [clean, firstLine, clean.slice(0, 36)].filter((c) => c.length >= 4);
  for (const needle of candidates) {
    const idx = lines.findIndex((l) => l.toLowerCase().includes(needle));
    if (idx >= 0) return idx;
  }
  return -1;
}

export const HubInspectorPane = memo(function HubInspectorPane({
  target,
  locale,
  onClose,
  onNavigateUri,
  onOpenCollab,
}: HubInspectorPaneProps) {
  const isZh = locale === "zh";
  const [fileState, setFileState] = useState<{
    key: string;
    lines: string[] | null;
    error: string | null;
  }>({ key: "", lines: null, error: null });
  const [reloadTick, setReloadTick] = useState(0);

  const sourceInfo = useMemo(() => {
    if (target.kind !== "source") return null;
    const uri = target.source.url ?? target.source.id;
    const parsed = uri ? parseFdbUri(uri) : null;
    const relPath = parsed?.kind === "file" ? parsed.target : null;
    const resolvedSpace = parsed?.spaceSlug || target.spaceSlug;
    const page = parsed?.params.p ? Number.parseInt(parsed.params.p, 10) : undefined;
    return { uri, parsed, relPath, resolvedSpace, page };
  }, [target]);

  const fileFetchKey =
    sourceInfo?.relPath && isTextFilePath(sourceInfo.relPath)
      ? `${sourceInfo.resolvedSpace}:${sourceInfo.relPath}:${reloadTick}`
      : "";
  const loadingFile = Boolean(fileFetchKey && fileState.key !== fileFetchKey);

  useEffect(() => {
    if (!fileFetchKey || !sourceInfo?.relPath) return;
    let active = true;
    const key = fileFetchKey;
    api
      .readFile(sourceInfo.resolvedSpace, sourceInfo.relPath)
      .then((res) => {
        if (!active) return;
        setFileState({
          key,
          lines: res.content.split(/\r?\n/),
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (!active) return;
        setFileState({
          key,
          lines: null,
          error: err instanceof Error ? err.message : isZh ? "加载文件失败" : "Failed to load file",
        });
      });
    return () => {
      active = false;
    };
  }, [fileFetchKey, isZh, sourceInfo?.relPath, sourceInfo?.resolvedSpace]);

  const headerTitle =
    target.kind === "artifact"
      ? target.payload.title
      : target.kind === "diff"
        ? target.payload.filename
        : target.source.title;

  const headerIcon =
    target.kind === "artifact" ? (
      <Code2
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
      />
    ) : target.kind === "diff" ? (
      <FileDiff
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
      />
    ) : (
      <BookOpen
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
      />
    );

  const downloadUrl = sourceInfo?.relPath
    ? api.getDownloadUrl(sourceInfo.resolvedSpace, sourceInfo.relPath)
    : null;

  const matchedLineIdx = useMemo(() => {
    if (target.kind !== "source" || !fileState.lines || fileState.key !== fileFetchKey) return -1;
    return findSnippetLine(fileState.lines, target.source.excerpt);
  }, [fileFetchKey, fileState.key, fileState.lines, target]);

  return (
    <aside
      aria-label={isZh ? "右侧速览栏" : "Inspector pane"}
      className="flex h-full min-h-0 flex-col bg-[var(--tone-bg-surface)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {headerIcon}
          <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
            {headerTitle}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {target.kind === "source" && sourceInfo?.uri && onOpenCollab && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onOpenCollab(sourceInfo.uri, target.source.title)}
              aria-label={isZh ? "双链与评论" : "Backlinks & comments"}
              className="h-7 gap-1 px-2 text-[length:var(--tone-text-xs)]"
            >
              <Link2
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span className="hidden xl:inline">{isZh ? "双链" : "Links"}</span>
            </ToneButton>
          )}
          {target.kind === "source" && sourceInfo?.uri && onNavigateUri && (
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => onNavigateUri(sourceInfo.uri)}
              className="h-7 gap-1 px-2 text-[length:var(--tone-text-xs)]"
            >
              <ExternalLink
                className="h-3 w-3"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>{isZh ? "打开" : "Open"}</span>
            </ToneButton>
          )}
          <ToneButton
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={isZh ? "关闭右侧速览栏" : "Close inspector"}
            className="tone-touch-target"
          >
            <X className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      </div>

      <div className="tone-scrollbar min-h-0 flex-1 overflow-y-auto p-3.5">
        {target.kind === "artifact" && (
          <Suspense fallback={<ToneSkeleton variant="text" lines={8} />}>
            {target.payload.kind === "mermaid" ||
            target.payload.kind === "html" ||
            target.payload.kind === "svg" ? (
              <LazyArtifactCodeBlock
                kind={target.payload.kind}
                code={target.payload.code}
                locale={locale}
                tall
              />
            ) : (
              <LazyHighlightedCodeBlock
                lang={target.payload.lang}
                code={target.payload.code}
                locale={locale}
              />
            )}
          </Suspense>
        )}

        {target.kind === "diff" && (
          <Suspense fallback={<ToneSkeleton variant="text" lines={8} />}>
            <LazyToneDiffViewer
              filename={target.payload.filename}
              oldCode={target.payload.oldCode}
              newCode={target.payload.newCode}
              defaultViewMode="unified"
              locale={locale}
            />
          </Suspense>
        )}

        {target.kind === "source" && (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <ToneBadge tone="neutral" className="font-mono">
                [{target.source.index}] {target.source.domain}
              </ToneBadge>
              {sourceInfo?.page !== undefined && (
                <ToneBadge tone="info" className="tone-tabular">
                  p.{sourceInfo.page}
                </ToneBadge>
              )}
              {typeof target.source.confidence === "number" && (
                <ToneBadge tone="success" className="tone-tabular">
                  {Math.round(
                    target.source.confidence <= 1
                      ? target.source.confidence * 100
                      : target.source.confidence,
                  )}
                  %
                </ToneBadge>
              )}
            </div>

            {target.source.excerpt && (
              <ToneCallout tone="neutral" title={isZh ? "引用摘录" : "Cited excerpt"}>
                <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                  {target.source.excerpt}
                </p>
              </ToneCallout>
            )}

            {sourceInfo?.relPath && isPdfFilePath(sourceInfo.relPath) && downloadUrl ? (
              <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                <iframe
                  src={`${downloadUrl}${sourceInfo.page ? `#page=${sourceInfo.page}` : ""}`}
                  title={target.source.title}
                  className="h-[480px] w-full border-0 bg-[var(--tone-bg-surface)]"
                />
              </div>
            ) : sourceInfo?.relPath && isImageFilePath(sourceInfo.relPath) && downloadUrl ? (
              <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2">
                <img
                  src={downloadUrl}
                  alt={target.source.title}
                  className="mx-auto max-h-[460px] w-full object-contain"
                />
              </div>
            ) : sourceInfo?.relPath && isTextFilePath(sourceInfo.relPath) ? (
              loadingFile ? (
                <ToneSkeleton variant="text" lines={8} />
              ) : fileState.error && fileState.key === fileFetchKey ? (
                <ToneEmptyState
                  compact
                  icon={
                    <FileText
                      className="h-5 w-5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  title={isZh ? "无法预览原文件" : "Could not preview file"}
                  description={fileState.error}
                  action={
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => setReloadTick((n) => n + 1)}
                    >
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "重试" : "Retry"}
                    </ToneButton>
                  }
                />
              ) : fileState.lines && fileState.key === fileFetchKey ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <span className="truncate font-mono">{sourceInfo.relPath}</span>
                    <span className="tone-tabular shrink-0">
                      {isZh ? `${fileState.lines.length} 行` : `${fileState.lines.length} lines`}
                    </span>
                  </div>
                  <div className="tone-scrollbar max-h-[460px] overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] leading-relaxed">
                    {fileState.lines.slice(0, 300).map((line, idx) => (
                      <div
                        key={idx}
                        className={toneCn(
                          "flex gap-2.5 px-1.5 py-0.5",
                          idx === matchedLineIdx &&
                            "rounded-[var(--tone-radius-sm)] bg-[var(--tone-warning-soft)] font-medium text-[var(--tone-ink)]",
                        )}
                      >
                        <span className="tone-tabular w-8 shrink-0 select-none text-right text-[var(--tone-ink-faint)]">
                          {idx + 1}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--tone-ink-secondary)]">
                          {line || " "}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null
            ) : (
              <ToneEmptyState
                compact
                icon={
                  <FileText
                    className="h-5 w-5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={target.source.title}
                description={sourceInfo?.uri || target.source.domain}
                action={
                  sourceInfo?.uri && onNavigateUri ? (
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => onNavigateUri(sourceInfo.uri)}
                    >
                      <ExternalLink
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "跳转查看完整资源" : "Open full resource"}
                    </ToneButton>
                  ) : undefined
                }
              />
            )}
          </div>
        )}
      </div>
    </aside>
  );
});
