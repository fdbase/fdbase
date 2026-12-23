import { ExternalLink, FileText, Link2, RefreshCw } from "lucide-react";
import { Suspense, lazy, memo, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { EcosystemLogo, resolveBuiltinLogoKey } from "@/components/ProviderLogo";
import { downloadTextFile } from "@/components/hub/HubExport";
import type { ToolDiffInspectPayload } from "@/components/hub/ToolCallTimeline";
import { createToneDiffHunks } from "@/components/tone/ai";
import {
  ToneArtifactCanvas,
  type ToneArtifactOutlineItem,
} from "@/components/tone/artifact-canvas";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import type { ToneDiffHunk } from "@/components/tone/diff-viewer";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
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
import { SearchRadarIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { classifyHumanError } from "@/lib/human-error";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown-code";
import { type FdbNavigateHandler, parseFdbUri } from "@/lib/navigation";

const LazyHighlightedCodeBlock = lazy(() => import("@/lib/markdown-code"));
const LazyArtifactCodeBlock = lazy(() => import("@/lib/markdown-artifact"));

export type HubInspectorTarget =
  | { kind: "artifact"; payload: MarkdownArtifactOpenPayload }
  | { kind: "diff"; payload: ToolDiffInspectPayload }
  | { kind: "source"; source: ToneCitationSource; spaceSlug: string }
  | { kind: "export"; title: string; filename: string; markdown: string };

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

function parseUnifiedDiffHunks(diffText: string): ToneDiffHunk[] {
  const lines = diffText.replace(/\r\n?/g, "\n").split("\n");
  const hunks: ToneDiffHunk[] = [];
  let current: { id: string; header: string; lines: ToneDiffHunk["lines"][number][] } | null = null;
  let oldLine = 1;
  let newLine = 1;

  const flush = () => {
    if (current && current.lines.length > 0) hunks.push(current);
    current = null;
  };

  for (const raw of lines) {
    if (raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("diff --git ")) continue;
    const m = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (m) {
      flush();
      oldLine = Number.parseInt(m[1], 10) || 1;
      newLine = Number.parseInt(m[2], 10) || 1;
      current = { id: `hunk-${hunks.length + 1}`, header: raw, lines: [] };
      continue;
    }
    if (!current && (raw.startsWith("+") || raw.startsWith("-") || raw.startsWith(" "))) {
      current = {
        id: `hunk-${hunks.length + 1}`,
        header: `@@ -${oldLine} +${newLine} @@`,
        lines: [],
      };
    }
    if (!current) continue;
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", newLine: newLine++, content: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", oldLine: oldLine++, content: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        content: raw.slice(1),
      });
    }
  }
  flush();
  return hunks;
}

function extractMarkdownOutline(markdown: string): ToneArtifactOutlineItem[] {
  const items: ToneArtifactOutlineItem[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const match = lines[idx]?.match(/^(#{1,3})\s+(.+?)\s*#*$/);
    if (!match) continue;
    const level = Math.min(3, match[1]!.length) as 1 | 2 | 3;
    items.push({
      id: `heading-${idx + 1}`,
      label: match[2]!,
      level,
      meta: `L${idx + 1}`,
    });
  }
  return items;
}

function formatInspectorReadError(err: unknown, isZh: boolean): string {
  const desc = classifyHumanError(err);
  switch (desc.summaryKey) {
    case "humanError.unauthorized":
      return isZh
        ? "登录已失效，请重新登录后查看文件。"
        : "Session expired. Sign in again to view this file.";
    case "humanError.forbidden":
      return isZh ? "没有权限查看此文件。" : "You do not have permission to view this file.";
    case "humanError.notFound":
      return isZh
        ? "未找到该文件，可能已被移动或删除。"
        : "File not found. It may have been moved or deleted.";
    case "humanError.offline":
      return isZh ? "网络连接异常，请稍后重试。" : "Network connection failed. Please try again.";
    case "humanError.timeout":
      return isZh
        ? "读取文件超时，请稍后重试。"
        : "Timed out while loading the file. Please try again.";
    case "humanError.serverBusy":
      return isZh ? "服务暂时繁忙，请稍后重试。" : "Service is temporarily busy. Please try again.";
    default:
      return isZh ? "加载文件失败，请稍后重试。" : "Failed to load file. Please try again.";
  }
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
          error: formatInspectorReadError(err, isZh),
        });
      });
    return () => {
      active = false;
    };
  }, [fileFetchKey, isZh, sourceInfo?.relPath, sourceInfo?.resolvedSpace]);

  const downloadUrl = sourceInfo?.relPath
    ? api.getDownloadUrl(sourceInfo.resolvedSpace, sourceInfo.relPath)
    : null;

  const matchedLineIdx = useMemo(() => {
    if (target.kind !== "source" || !fileState.lines || fileState.key !== fileFetchKey) return -1;
    return findSnippetLine(fileState.lines, target.source.excerpt);
  }, [fileFetchKey, fileState.key, fileState.lines, target]);

  const diffHunks = useMemo<ToneDiffHunk[] | undefined>(() => {
    if (target.kind !== "diff") return undefined;
    if (target.payload.diffText) {
      return parseUnifiedDiffHunks(target.payload.diffText);
    }
    if (target.payload.oldCode !== undefined || target.payload.newCode !== undefined) {
      return createToneDiffHunks(target.payload.oldCode ?? "", target.payload.newCode ?? "", {
        filename: target.payload.filename,
      });
    }
    return undefined;
  }, [target]);

  const artifactDiffHunks = useMemo<ToneDiffHunk[] | undefined>(() => {
    if (target.kind !== "artifact" || target.payload.kind !== "diff") return undefined;
    return parseUnifiedDiffHunks(target.payload.code);
  }, [target]);

  const exportOutline = useMemo<ToneArtifactOutlineItem[] | undefined>(() => {
    if (target.kind !== "export") return undefined;
    const outline = extractMarkdownOutline(target.markdown);
    return outline.length > 0 ? outline : undefined;
  }, [target]);

  if (target.kind === "artifact") {
    const isVisualArtifact =
      target.payload.kind === "mermaid" ||
      target.payload.kind === "html" ||
      target.payload.kind === "svg";
    const isDiffArtifact = target.payload.kind === "diff";
    const typeLabel =
      target.payload.kind === "mermaid"
        ? "Mermaid"
        : target.payload.kind === "html"
          ? "HTML"
          : target.payload.kind === "svg"
            ? "SVG"
            : isDiffArtifact
              ? "Diff"
              : (target.payload.lang || "Code").toUpperCase();
    const ext = target.payload.lang || target.payload.kind || "txt";
    const filename = target.payload.title.includes(".")
      ? target.payload.title
      : `${target.payload.title.replace(/[^a-zA-Z0-9._-]+/g, "-") || "artifact"}.${ext}`;

    return (
      <aside
        aria-label={isZh ? "产物画布" : "Artifact canvas"}
        className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)] p-2.5"
      >
        <ToneArtifactCanvas
          title={target.payload.title}
          typeLabel={typeLabel}
          code={target.payload.code}
          language={target.payload.lang || target.payload.kind}
          filename={filename}
          hunks={artifactDiffHunks}
          defaultViewMode={isDiffArtifact ? "diff" : "preview"}
          preview={
            <Suspense fallback={<ToneSkeleton variant="text" lines={8} />}>
              {isVisualArtifact ? (
                <LazyArtifactCodeBlock
                  kind={target.payload.kind as "mermaid" | "html" | "svg"}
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
          }
          onDownload={(content, dlName) => downloadTextFile(content, dlName)}
          onClose={hideHeader ? undefined : onClose}
          locale={locale}
          className="flex min-h-0 flex-1 flex-col"
        />
      </aside>
    );
  }

  if (target.kind === "diff") {
    const fallbackCode = target.payload.newCode ?? target.payload.diffText ?? "";
    return (
      <aside
        aria-label={isZh ? "变更对比画布" : "Diff canvas"}
        className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)] p-2.5"
      >
        <ToneArtifactCanvas
          title={target.payload.filename}
          typeLabel="Diff"
          filename={target.payload.filename}
          code={fallbackCode}
          hunks={diffHunks}
          defaultViewMode="diff"
          onDownload={(content, dlName) => downloadTextFile(content, dlName)}
          onClose={hideHeader ? undefined : onClose}
          locale={locale}
          className="flex min-h-0 flex-1 flex-col"
        />
      </aside>
    );
  }

  if (target.kind === "export") {
    return (
      <aside
        aria-label={isZh ? "导出预览画布" : "Export preview canvas"}
        className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)] p-2.5"
      >
        <ToneArtifactCanvas
          title={target.title}
          typeLabel="Markdown"
          subtitle={target.filename}
          filename={target.filename}
          code={target.markdown}
          language="text"
          outline={exportOutline}
          defaultViewMode="preview"
          preview={
            <div className="p-1">
              <ToneStreamMarkdown
                content={target.markdown}
                mode="static"
                size="sm"
                onNavigateUri={onNavigateUri}
                locale={locale}
              />
            </div>
          }
          onDownload={(content, dlName) =>
            downloadTextFile(content, dlName, "text/markdown;charset=utf-8")
          }
          onClose={hideHeader ? undefined : onClose}
          locale={locale}
          className="flex min-h-0 flex-1 flex-col"
        />
      </aside>
    );
  }

  // target.kind === "source"
  const sourceCodeText =
    fileState.lines && fileState.key === fileFetchKey
      ? fileState.lines.slice(0, 300).join("\n")
      : undefined;

  const sourceBrandKey = useMemo(() => {
    if (target.kind !== "source") return null;
    const candidates = [
      target.source.domain ?? "",
      sourceInfo?.uri ?? "",
      target.source.title ?? "",
    ];
    for (const raw of candidates) {
      const resolved = resolveBuiltinLogoKey(raw);
      if (resolved) return resolved;
      const lower = raw.toLowerCase();
      if (lower.includes("github")) return "github";
      if (lower.includes("gitlab")) return "gitlab";
      if (lower.includes("gitea")) return "gitea";
      if (lower.includes("postgres")) return "postgres";
      if (lower.includes("webdav")) return "webdav";
      if (lower.includes("mcp")) return "mcp";
    }
    return null;
  }, [sourceInfo?.uri, target]);

  const sourcePreviewBody = (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {sourceBrandKey && (
            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)]">
              <EcosystemLogo tool={sourceBrandKey} size={15} variant="duotone" />
            </span>
          )}
          <ToneCitationChip
            source={target.source}
            showDomain
            onSelect={() => {
              if (sourceInfo?.uri) onNavigateUri?.(sourceInfo.uri);
            }}
            locale={locale}
          />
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
        {sourceInfo?.uri && (onOpenCollab || onNavigateUri) && (
          <div className="flex flex-wrap items-center gap-1">
            {onOpenCollab && (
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
                <span>{isZh ? "双链" : "Links"}</span>
              </ToneButton>
            )}
            {onNavigateUri && (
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
          </div>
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
            aria-label={isZh ? `放大查看 ${target.source.title}` : `Zoom ${target.source.title}`}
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
              <FileText className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            title={isZh ? "无法预览原文件" : "Could not preview file"}
            description={fileState.error}
            action={
              <ToneButton variant="secondary" size="xs" onClick={() => setReloadTick((n) => n + 1)}>
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "重试" : "Retry"}
              </ToneButton>
            }
          />
        ) : sourceCodeText !== undefined ? (
          <ToneCodeBlock
            code={sourceCodeText}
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
          illustration={<SearchRadarIllustration size="sm" animated />}
          icon={<FileText className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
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
  );

  if (hideHeader) {
    return (
      <aside
        aria-label={isZh ? "来源速览" : "Source inspector"}
        className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)]"
      >
        <ToneScrollArea className="min-h-0 min-w-0 flex-1" viewportClassName="min-w-0 p-3.5">
          {sourcePreviewBody}
        </ToneScrollArea>
      </aside>
    );
  }

  return (
    <aside
      aria-label={isZh ? "来源速览画布" : "Source canvas"}
      className="flex h-full min-h-0 min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)] p-2.5"
    >
      <ToneArtifactCanvas
        title={target.source.title}
        typeLabel={isZh ? "引用来源" : "Source"}
        subtitle={target.source.domain}
        filename={sourceInfo?.relPath ?? `${target.source.title}.txt`}
        code={sourceCodeText}
        defaultViewMode="preview"
        preview={sourcePreviewBody}
        onDownload={
          sourceCodeText !== undefined
            ? (content, dlName) => downloadTextFile(content, dlName)
            : undefined
        }
        onClose={onClose}
        locale={locale}
        className="flex min-h-0 flex-1 flex-col"
      />
    </aside>
  );
});
