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
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLightbox } from "@/components/ui/lightbox";
import { ToneProse } from "@/components/ui/prose";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown-code";
import { type FdbNavigateHandler, parseFdbUri } from "@/lib/navigation";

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
  hideHeader?: boolean;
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
  hideHeader = false,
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
  const [lightboxOpen, setLightboxOpen] = useState(false);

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
      className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)]"
    >
      {!hideHeader ? (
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
                className="tone-touch-target h-7 gap-1 px-2 text-[length:var(--tone-text-xs)]"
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
                className="tone-touch-target h-7 gap-1 px-2 text-[length:var(--tone-text-xs)]"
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
      ) : target.kind === "source" && sourceInfo?.uri && (onOpenCollab || onNavigateUri) ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-b border-[var(--tone-border)] px-4 py-2">
          {onOpenCollab && (
            <ToneButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenCollab(sourceInfo.uri, target.source.title)}
              className="tone-touch-target min-h-10 gap-1.5"
            >
              <Link2
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>{isZh ? "双链与评论" : "Backlinks & comments"}</span>
            </ToneButton>
          )}
          {onNavigateUri && (
            <ToneButton
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onNavigateUri(sourceInfo.uri)}
              className="tone-touch-target min-h-10 gap-1.5"
            >
              <ExternalLink
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>{isZh ? "打开原文件" : "Open file"}</span>
            </ToneButton>
          )}
        </div>
      ) : null}

      <ToneScrollArea className="min-h-0 min-w-0 flex-1" viewportClassName="min-w-0 p-3.5">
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
                <ToneProse size="sm" measure={false} className="text-[var(--tone-ink-secondary)]">
                  <p>{target.source.excerpt}</p>
                </ToneProse>
              </ToneCallout>
            )}

            {sourceInfo?.relPath && isPdfFilePath(sourceInfo.relPath) && downloadUrl ? (
              <ToneCard variant="subtle" radius="md" className="overflow-hidden">
                <iframe
                  src={`${downloadUrl}${sourceInfo.page ? `#page=${sourceInfo.page}` : ""}`}
                  title={target.source.title}
                  className="h-[480px] w-full border-0 bg-[var(--tone-bg-surface)]"
                />
              </ToneCard>
            ) : sourceInfo?.relPath && isImageFilePath(sourceInfo.relPath) && downloadUrl ? (
              <ToneCard variant="subtle" radius="md" className="overflow-hidden p-2">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  onClick={() => setLightboxOpen(true)}
                  aria-label={
                    isZh ? `放大查看 ${target.source.title}` : `Zoom ${target.source.title}`
                  }
                  className="h-auto w-full cursor-zoom-in p-0 hover:bg-transparent"
                >
                  <img
                    src={downloadUrl}
                    alt={target.source.title}
                    className="mx-auto max-h-[460px] w-full object-contain"
                  />
                </ToneButton>
                <ToneLightbox
                  open={lightboxOpen}
                  onClose={() => setLightboxOpen(false)}
                  locale={locale}
                  items={[
                    {
                      src: downloadUrl,
                      alt: target.source.title,
                      title: target.source.title,
                      downloadUrl,
                      downloadName: target.source.title,
                    },
                  ]}
                />
              </ToneCard>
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
                <ToneCodeBlock
                  code={fileState.lines.slice(0, 300).join("\n")}
                  title={sourceInfo.relPath}
                  highlightLines={matchedLineIdx >= 0 ? [matchedLineIdx + 1] : undefined}
                  showLineNumbers
                  maxHeight={460}
                  locale={locale}
                />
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
      </ToneScrollArea>
    </aside>
  );
});
