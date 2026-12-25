import { AlertTriangle, RefreshCw } from "lucide-react";
import { useMemo } from "react";

import { EcosystemLogo, hasBuiltinLogo } from "@/components/ProviderLogo";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneContextTray, type ToneContextItem } from "@/components/tone/context-tray";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { type FileIconStatus, FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneProse } from "@/components/ui/prose";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import type { KBRefinedResponse, KBReindexRequest } from "@/lib/api-kb";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import type { PreviewViewTab } from "./SpacesFilePreview";

function mapRefineryBadgeTone(status?: string): ToneBadgeTone {
  switch (status) {
    case "indexed":
    case "ready":
      return "success";
    case "parsing":
    case "queued":
    case "pending":
      return "info";
    case "partial":
      return "warning";
    case "failed":
      return "destructive";
    default:
      return "neutral";
  }
}

export interface SpacesRefinedDiagnosticsProps {
  showDiagnosticBar: boolean;
  effectiveRefineryStatus?: string;
  refinedData: KBRefinedResponse | null;
  ragChunksEnabled: boolean;
  reindexing: boolean;
  viewTab: PreviewViewTab;
  toneLocale: ToneLocale;
  onChangeViewTab: (tab: PreviewViewTab) => void;
  onReindexWithTier: (tier: KBReindexRequest["tier"], ocr?: boolean) => Promise<void>;
}

export function SpacesRefinedDiagnostics({
  showDiagnosticBar,
  effectiveRefineryStatus,
  refinedData,
  ragChunksEnabled,
  reindexing,
  viewTab,
  toneLocale,
  onChangeViewTab,
  onReindexWithTier,
}: SpacesRefinedDiagnosticsProps) {
  const isZh = toneLocale === "zh";
  if (!showDiagnosticBar) return null;

  return (
    <>
      {(refinedData?.needs_ocr ||
        refinedData?.refinery_error ||
        effectiveRefineryStatus === "failed") && (
        <ToneCard
          variant="subtle"
          radius="md"
          className="flex flex-wrap items-center justify-between gap-2 border border-[var(--tone-warning-border)] px-3 py-2 text-[length:var(--tone-text-xs)]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="font-medium text-[var(--tone-ink)]">
              {refinedData?.needs_ocr
                ? isZh
                  ? "检测到该文件可能是扫描图片，可启用高精度文字识别"
                  : "This file looks like a scanned image — run text recognition for better search"
                : isZh
                  ? "文件内容提取未完成，可重新尝试"
                  : "Document text extraction did not finish. Try re-extracting."}
            </span>
          </div>
          {refinedData?.needs_ocr ? (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={reindexing}
              onClick={() => void onReindexWithTier("tier1_sidecar", true)}
            >
              {isZh ? "识别扫描件文字" : "Extract scanned text"}
            </ToneButton>
          ) : (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={reindexing}
              onClick={() => void onReindexWithTier("auto")}
            >
              {isZh ? "重新提取" : "Retry extraction"}
            </ToneButton>
          )}
        </ToneCard>
      )}

      <ToneL2Disclosure
        label={isZh ? "解析与索引技术详情" : "Parsing & index details"}
        copyValue={
          refinedData?.refinery_error ||
          (refinedData?.refinery_warnings?.length
            ? refinedData.refinery_warnings.join("\n")
            : undefined)
        }
        locale={toneLocale}
      >
        <div className="flex flex-wrap items-center gap-2">
          {effectiveRefineryStatus && (
            <ToneBadge tone={mapRefineryBadgeTone(effectiveRefineryStatus)}>
              {effectiveRefineryStatus}
            </ToneBadge>
          )}
          {refinedData?.refinery_engine && (
            <span className="inline-flex items-center gap-1.5 font-mono text-[var(--tone-ink-secondary)]">
              {hasBuiltinLogo(refinedData.refinery_engine) && (
                <EcosystemLogo
                  tool={refinedData.refinery_engine}
                  name={refinedData.refinery_engine}
                  size={14}
                  variant="duotone"
                />
              )}
              {refinedData.refinery_tier
                ? `${refinedData.refinery_tier} / ${refinedData.refinery_engine}`
                : refinedData.refinery_engine}
            </span>
          )}
          {typeof refinedData?.page_count === "number" && refinedData.page_count > 0 && (
            <span className="tone-tabular text-[var(--tone-ink-muted)]">
              {isZh ? `${refinedData.page_count} 页` : `${refinedData.page_count} pages`}
            </span>
          )}
          {typeof refinedData?.chunks_count === "number" && refinedData.chunks_count > 0 && (
            <span className="tone-tabular text-[var(--tone-ink-muted)]">
              {isZh ? `${refinedData.chunks_count} 段索引` : `${refinedData.chunks_count} segments`}
            </span>
          )}
          {refinedData?.ocr_applied && (
            <ToneBadge tone="ai">{isZh ? "已启用文字识别" : "Text recognition"}</ToneBadge>
          )}
          {ragChunksEnabled && (
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() =>
                onChangeViewTab(
                  viewTab === "chunks" ? (refinedData?.markdown ? "parsed" : "original") : "chunks",
                )
              }
            >
              {viewTab === "chunks"
                ? isZh
                  ? "返回文件视图"
                  : "Back to file"
                : isZh
                  ? "查看索引片段"
                  : "Inspect segments"}
            </ToneButton>
          )}
        </div>
        {refinedData?.refinery_error && (
          <p className="break-words font-mono text-[var(--tone-danger-ink)]">
            {refinedData.refinery_error}
          </p>
        )}
        {!refinedData?.refinery_error &&
          refinedData?.refinery_warnings &&
          refinedData.refinery_warnings.length > 0 && (
            <p className="break-words text-[var(--tone-warning-ink)]">
              {refinedData.refinery_warnings.join("；")}
            </p>
          )}
      </ToneL2Disclosure>
    </>
  );
}

export interface SpacesRefinedPaneProps {
  mode: "parsed" | "chunks";
  fileName: string;
  relPath: string;
  mimeType: string;
  fdbUri: string;
  iconStatus: FileIconStatus | null;
  refinedLoading: boolean;
  refinedData: KBRefinedResponse | null;
  refinedError: string | null;
  reindexing: boolean;
  toneLocale: ToneLocale;
  onReindexWithTier: (tier: KBReindexRequest["tier"], ocr?: boolean) => Promise<void>;
  onAskAiAboutFile: (relPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesRefinedPane({
  mode,
  fileName,
  relPath,
  mimeType,
  fdbUri,
  iconStatus,
  refinedLoading,
  refinedData,
  refinedError,
  reindexing,
  toneLocale,
  onReindexWithTier,
  onAskAiAboutFile,
  onNavigateUri,
}: SpacesRefinedPaneProps) {
  const isZh = toneLocale === "zh";

  const chunkProvenance = useMemo(() => {
    const chunks = refinedData?.chunks ?? [];
    const sources: ToneCitationSource[] = chunks.slice(0, 12).map((chunk, idx) => {
      const heading = chunk.heading_path?.filter(Boolean).join(" › ");
      const loc =
        typeof chunk.page === "number"
          ? `p.${chunk.page}`
          : typeof chunk.line_start === "number"
            ? `L${chunk.line_start}`
            : `#${(chunk.chunk_index ?? idx) + 1}`;
      return {
        id: chunk.id ?? `chunk-${chunk.chunk_index ?? idx}`,
        index: idx + 1,
        title: heading ? `${heading} (${loc})` : `${fileName} · ${loc}`,
        domain: chunk.block_type || "chunk",
        url: fdbUri || undefined,
        excerpt: chunk.content.slice(0, 180),
      };
    });
    const contextItems: ToneContextItem[] = chunks.slice(0, 24).map((chunk, idx) => {
      const heading = chunk.heading_path?.filter(Boolean).join(" › ");
      return {
        id: chunk.id ?? `ctx-chunk-${chunk.chunk_index ?? idx}`,
        category: "file",
        label: heading || `${fileName} #${(chunk.chunk_index ?? idx) + 1}`,
        detail:
          typeof chunk.page === "number"
            ? `p.${chunk.page}`
            : typeof chunk.line_start === "number"
              ? `L${chunk.line_start}`
              : chunk.block_type || undefined,
        tokens: Math.max(1, Math.ceil(chunk.content.length / 4)),
        enabled: true,
      };
    });
    return { sources, contextItems };
  }, [fdbUri, fileName, refinedData?.chunks]);

  if (mode === "parsed") {
    if (refinedLoading && !refinedData) {
      return (
        <div className="space-y-2.5 py-4">
          <ToneSkeleton className="h-5 w-1/3" />
          <ToneSkeleton variant="text" lines={6} />
        </div>
      );
    }
    if (refinedData?.markdown) {
      return (
        <ToneCard radius="md" className="min-w-0 max-w-full flex-1 overflow-hidden">
          <ToneScrollArea maxHeight={540} viewportClassName="min-w-0 p-4">
            <div className="min-w-0 max-w-full">
              <ToneStreamMarkdown
                content={refinedData.markdown}
                mode="static"
                onNavigateUri={onNavigateUri}
                locale={toneLocale}
              />
            </div>
          </ToneScrollArea>
        </ToneCard>
      );
    }
    return (
      <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50 p-6">
        <ToneEmptyState
          compact
          icon={
            <FileTypeIcon fileName={fileName} mimeType={mimeType} size="lg" status={iconStatus} />
          }
          title={
            refinedError
              ? isZh
                ? "暂时无法提取文件文本"
                : "Could not extract document text"
              : isZh
                ? "尚未提取纯文本内容"
                : "No extracted text available yet"
          }
          action={
            <ToneButton
              variant="secondary"
              size="sm"
              loading={reindexing}
              onClick={() => void onReindexWithTier("auto")}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "立即提取" : "Extract Now"}
            </ToneButton>
          }
        />
      </div>
    );
  }

  if (refinedLoading && !refinedData?.chunks) {
    return (
      <div className="space-y-2.5 py-4">
        <ToneSkeleton className="h-5 w-1/3" />
        <ToneSkeleton variant="text" lines={6} />
      </div>
    );
  }

  if (!refinedData?.chunks || refinedData.chunks.length === 0) {
    return (
      <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50 p-6 text-center">
        <ToneEmptyState
          compact
          illustration="empty"
          title={refinedError || (isZh ? "暂无分块索引数据" : "No indexed chunks available yet")}
        />
      </div>
    );
  }

  return (
    <div data-hci-layer="l2" className="flex min-h-0 flex-1 flex-col gap-2.5">
      {chunkProvenance.sources.length > 0 && (
        <ToneSourcesBar
          sources={chunkProvenance.sources}
          locale={toneLocale}
          onSelectSource={() => {
            if (relPath) onAskAiAboutFile(relPath);
          }}
        />
      )}
      {chunkProvenance.contextItems.length > 0 && (
        <ToneContextTray
          items={chunkProvenance.contextItems}
          maxTokens={32000}
          title={isZh ? "文档索引片段概览" : "Indexed Segment Overview"}
          locale={toneLocale}
        />
      )}
      <ToneScrollArea maxHeight={420} className="flex-1" viewportClassName="space-y-2.5 pr-1">
        {refinedData.chunks.map((chunk, idx) => {
          const heading = chunk.heading_path?.filter(Boolean).join(" › ");
          const src = chunkProvenance.sources[idx];
          return (
            <ToneCard
              key={chunk.id ?? `chunk-${chunk.chunk_index ?? idx}`}
              radius="md"
              className="p-3"
            >
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)]">
                <div className="flex flex-wrap items-center gap-1.5">
                  {src ? (
                    <ToneCitationChip source={src} locale={toneLocale} />
                  ) : (
                    <ToneBadge tone="neutral" className="tone-tabular">
                      #{chunk.chunk_index !== undefined ? chunk.chunk_index + 1 : idx + 1}
                    </ToneBadge>
                  )}
                  {chunk.block_type && <ToneBadge tone="info">{chunk.block_type}</ToneBadge>}
                  {typeof chunk.page === "number" && (
                    <ToneBadge tone="neutral" className="tone-tabular">
                      p.{chunk.page}
                    </ToneBadge>
                  )}
                  {typeof chunk.line_start === "number" && (
                    <span className="tone-tabular font-mono text-[var(--tone-ink-muted)]">
                      L{chunk.line_start}
                      {typeof chunk.line_end === "number" && chunk.line_end > chunk.line_start
                        ? `-L${chunk.line_end}`
                        : ""}
                    </span>
                  )}
                </div>
                {heading && (
                  <span className="truncate text-[var(--tone-ink-muted)]" title={heading}>
                    {heading}
                  </span>
                )}
              </div>
              <ToneProse
                size="sm"
                measure={false}
                className="whitespace-pre-wrap break-words text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
              >
                {chunk.content}
              </ToneProse>
            </ToneCard>
          );
        })}
      </ToneScrollArea>
    </div>
  );
}
