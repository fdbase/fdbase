import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  LocateFixed,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSlider } from "@/components/ui/slider";
import {
  ToneToolbar,
  ToneToolbarButton,
  ToneToolbarGroup,
  ToneToolbarLink,
  ToneToolbarSeparator,
} from "@/components/ui/toolbar";
import { useDataT } from "@/lib/api-data";
import { apiKb } from "@/lib/api-kb";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  type AnomalyLevel,
  extractSourceTitle,
  normalizeBBox,
  resolveSourceRelPath,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { CellSource } from "@/types";
import { normalizeCellSource } from "./tables/table-format";

export interface SourceBboxTarget {
  spaceSlug: string;
  rowLabel: string;
  fieldName: string;
  cellDisplayValue: string;
  source: CellSource;
  anomalyLevel: AnomalyLevel;
  anomalyReason?: string;
}

interface SourceBboxViewerProps {
  open: boolean;
  target: SourceBboxTarget | null;
  onClose: () => void;
  onOpenFullFile: (spaceSlug: string, relPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

function isImagePath(relPath: string | null): boolean {
  if (!relPath) return false;
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".svg")
  );
}

function isPdfPath(relPath: string | null): boolean {
  if (!relPath) return false;
  return relPath.toLowerCase().endsWith(".pdf");
}

export function resolveSourcePdfPageImageUrl(
  refineryEnabled: boolean,
  spaceSlug: string | undefined,
  relPath: string | null,
  hasBbox: boolean,
  page: number,
): string | null {
  if (!refineryEnabled || !spaceSlug || !relPath || !isPdfPath(relPath) || !hasBbox) {
    return null;
  }
  return apiKb.getPageImageUrl(spaceSlug, relPath, page);
}

function isPlainTextPath(relPath: string | null): boolean {
  if (!relPath) return false;
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".csv") ||
    lower.endsWith(".json") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml")
  );
}

function findMatchedLineIndex(
  lines: ReadonlyArray<string>,
  snippet: string,
  cellDisplayValue: string,
  sourceRow?: number,
): number {
  const candidates: string[] = [];
  const trimmedSnippet = snippet.trim();
  if (trimmedSnippet) {
    candidates.push(trimmedSnippet.toLowerCase());
    const firstLine = trimmedSnippet.split(/\r?\n/)[0]?.trim();
    if (firstLine && firstLine.length >= 3) candidates.push(firstLine.toLowerCase());
    if (trimmedSnippet.length > 48) candidates.push(trimmedSnippet.slice(0, 48).toLowerCase());
    if (trimmedSnippet.length > 24) candidates.push(trimmedSnippet.slice(0, 24).toLowerCase());
    for (const token of trimmedSnippet.split(/[\s,，;；|·]+/)) {
      const clean = token.trim();
      if (clean.length >= 4) candidates.push(clean.toLowerCase());
    }
  }
  const cleanDisplay = cellDisplayValue.trim();
  if (cleanDisplay && cleanDisplay !== "—") {
    candidates.push(cleanDisplay.toLowerCase());
    const numericOnly = cleanDisplay.replace(/[^0-9.]/g, "");
    if (numericOnly.length >= 3) candidates.push(numericOnly);
  }

  for (const needle of candidates) {
    const idx = lines.findIndex((line) => line.toLowerCase().includes(needle));
    if (idx >= 0) return idx;
  }

  if (typeof sourceRow === "number" && Number.isFinite(sourceRow) && sourceRow >= 1) {
    return Math.min(lines.length - 1, Math.max(0, Math.trunc(sourceRow) - 1));
  }
  return -1;
}

export function SourceBboxViewer({
  open,
  target,
  onClose,
  onOpenFullFile,
  onNavigateUri,
}: SourceBboxViewerProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const { refineryEnabled } = useShellCapabilities();
  const normalizedSource = useMemo(() => normalizeCellSource(target?.source), [target?.source]);

  const anchorPage = Math.max(1, normalizedSource?.page ?? 1);
  const knownTotalPages =
    typeof normalizedSource?.total_pages === "number" && normalizedSource.total_pages >= anchorPage
      ? normalizedSource.total_pages
      : null;

  const relPath = useMemo(() => resolveSourceRelPath(normalizedSource), [normalizedSource]);
  const targetKey = target
    ? `${target.spaceSlug}:${target.rowLabel}:${target.fieldName}:${relPath ?? ""}:${anchorPage}`
    : "";

  const [pageState, setPageState] = useState<{ key: string; page: number }>({
    key: targetKey,
    page: anchorPage,
  });
  const [previewState, setPreviewState] = useState<{ key: string; lines: string[] | null }>({
    key: "",
    lines: null,
  });
  const matchedLineRef = useRef<HTMLDivElement | null>(null);
  const [imageErrorKey, setImageErrorKey] = useState<string | null>(null);
  const [pdfPageImgFailedKey, setPdfPageImgFailedKey] = useState<string | null>(null);
  const [pdfFallbackKey, setPdfFallbackKey] = useState<string | null>(null);
  const [textErrorKey, setTextErrorKey] = useState<string | null>(null);
  const [previewRetryTick, setPreviewRetryTick] = useState(0);
  const [zoomState, setZoomState] = useState<{ key: string; zoom: number }>({
    key: targetKey,
    zoom: 100,
  });

  const activePage = pageState.key === targetKey ? pageState.page : anchorPage;
  const imageZoom = zoomState.key === targetKey ? zoomState.zoom : 100;
  const setImageZoom = (next: number) =>
    setZoomState({ key: targetKey, zoom: Math.max(50, Math.min(250, Math.round(next))) });
  const allTextLines = previewState.key === targetKey ? previewState.lines : null;
  const imageFailed = imageErrorKey === targetKey;
  const pdfPageKey = `${targetKey}:p${activePage}`;
  const pdfPageImageFailed = pdfPageImgFailedKey === pdfPageKey;
  const showPdfFallback = pdfFallbackKey === targetKey;
  const textFailed = textErrorKey === targetKey;

  function handleRetryPreview() {
    setImageErrorKey(null);
    setPdfPageImgFailedKey(null);
    setPdfFallbackKey(null);
    setTextErrorKey(null);
    setPreviewRetryTick((tick) => tick + 1);
  }

  const setActivePage = (next: number | ((prev: number) => number)) => {
    setPageState((prev) => {
      const current = prev.key === targetKey ? prev.page : anchorPage;
      const resolved = typeof next === "function" ? next(current) : next;
      return { key: targetKey, page: Math.max(1, resolved) };
    });
  };

  const docTitle = useMemo(() => extractSourceTitle(normalizedSource), [normalizedSource]);
  const bbox = useMemo(() => normalizeBBox(normalizedSource?.bbox), [normalizedSource?.bbox]);
  const snippet = useMemo(
    () =>
      (
        normalizedSource?.snippet ||
        normalizedSource?.excerpt ||
        normalizedSource?.anchor ||
        ""
      ).trim(),
    [normalizedSource?.anchor, normalizedSource?.excerpt, normalizedSource?.snippet],
  );
  const isImage = useMemo(() => isImagePath(relPath), [relPath]);
  const isPdf = useMemo(() => isPdfPath(relPath), [relPath]);
  const isText = useMemo(() => isPlainTextPath(relPath), [relPath]);
  const loadingText = isText && Boolean(relPath) && !textFailed && previewState.key !== targetKey;
  const downloadUrl = useMemo(
    () => (target && relPath ? api.getDownloadUrl(target.spaceSlug, relPath) : null),
    [relPath, target],
  );
  const pdfEmbedUrl = useMemo(
    () => (downloadUrl && isPdf ? `${downloadUrl}#page=${activePage}` : null),
    [activePage, downloadUrl, isPdf],
  );
  const pdfPageImageUrl = useMemo(
    () =>
      resolveSourcePdfPageImageUrl(
        refineryEnabled,
        target?.spaceSlug,
        relPath,
        Boolean(bbox),
        activePage,
      ),
    [activePage, bbox, refineryEnabled, relPath, target?.spaceSlug],
  );

  // Full-file text preview fetch for text/markdown/csv sources (located via snippet/anchor/row)
  useEffect(() => {
    if (!open || !target || !relPath || !isText) {
      return;
    }
    let active = true;
    const key = targetKey;
    api
      .readFile(target.spaceSlug, relPath)
      .then((fc) => {
        if (!active) return;
        const lines = fc.content.split(/\r?\n/).map((line) => line.trimEnd());
        setPreviewState({ key, lines: lines.length > 0 ? lines : null });
        setTextErrorKey((prev) => (prev === key ? null : prev));
      })
      .catch(() => {
        if (active) {
          setPreviewState({ key, lines: null });
          setTextErrorKey(key);
        }
      });
    return () => {
      active = false;
    };
  }, [isText, open, previewRetryTick, relPath, target, targetKey]);

  const textWindow = useMemo(() => {
    if (!allTextLines || allTextLines.length === 0) return null;
    const matchedIdx = findMatchedLineIndex(
      allTextLines,
      snippet,
      target?.cellDisplayValue ?? "",
      normalizedSource?.row,
    );
    const radius = 20;
    const startIdx = matchedIdx >= 0 ? Math.max(0, matchedIdx - radius) : 0;
    const endIdx =
      matchedIdx >= 0
        ? Math.min(allTextLines.length, matchedIdx + radius + 1)
        : Math.min(allTextLines.length, 40);
    return {
      lines: allTextLines.slice(startIdx, endIdx),
      startIdx,
      endIdx,
      totalLines: allTextLines.length,
      matchedIdx,
    };
  }, [allTextLines, normalizedSource?.row, snippet, target?.cellDisplayValue]);

  useEffect(() => {
    if (!open || !textWindow || textWindow.matchedIdx < 0) return;
    const raf = window.requestAnimationFrame(() => {
      matchedLineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, textWindow]);

  const isCritical = target?.anomalyLevel === "critical";
  const isWarning = target?.anomalyLevel === "warning";
  const isAnchorPage = activePage === anchorPage;
  const confidencePct =
    typeof target?.source.confidence === "number" && Number.isFinite(target.source.confidence)
      ? Math.round(target.source.confidence * 100)
      : null;

  const boxStyle = useMemo(() => {
    if (!bbox) return null;
    const visualWidth = Math.max(bbox.widthPct, 4);
    const visualHeight = Math.max(bbox.heightPct, 3.2);
    const clampedLeft = Math.min(bbox.leftPct, 100 - visualWidth);
    const clampedTop = Math.min(bbox.topPct, 100 - visualHeight);
    return {
      left: `${clampedLeft}%`,
      top: `${clampedTop}%`,
      width: `${visualWidth}%`,
      height: `${visualHeight}%`,
    };
  }, [bbox]);

  function handleOpenTargetFile() {
    if (!target) return;
    onClose();
    if (relPath) {
      onOpenFullFile(target.spaceSlug, relPath);
    } else if (normalizedSource?.source_uri && onNavigateUri) {
      onNavigateUri(normalizedSource.source_uri);
    }
  }

  return (
    <ToneSheet
      open={open && Boolean(target)}
      onClose={onClose}
      side="right"
      title={t("tables.sourceViewer.title")}
      locale={toneLocale}
      className="w-full max-w-full sm:max-w-2xl"
      footer={
        target ? (
          <>
            {downloadUrl && (
              <ToneButton
                variant="secondary"
                size="sm"
                render={<a href={downloadUrl} download={docTitle || "source"} />}
              >
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("tables.sourceViewer.downloadFile")}
              </ToneButton>
            )}
            {(relPath || (normalizedSource?.source_uri && onNavigateUri)) && (
              <ToneButton variant="primary" size="sm" onClick={handleOpenTargetFile}>
                <ExternalLink
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("tables.sourceViewer.openFullFile")}
              </ToneButton>
            )}
          </>
        ) : undefined
      }
    >
      {target && (
        <div className="min-w-0 max-w-full space-y-4">
          {(isCritical || isWarning) && (
            <ToneCallout tone={isCritical ? "destructive" : "warning"} title={null}>
              {t("tables.sourceViewer.anomalyBanner", {
                reason:
                  target.anomalyReason ||
                  target.source.reason ||
                  t("tables.sourceViewer.anomalyDefaultReason"),
              })}
            </ToneCallout>
          )}

          {/* Evidence Metadata & Excerpt */}
          <div className="space-y-3">
            <ToneDescriptions
              bordered={false}
              columns={1}
              layout="horizontal"
              title={
                <span className="flex min-w-0 max-w-full items-center gap-2 text-[length:var(--tone-text-sm)]">
                  <FileTypeIcon
                    fileName={relPath || docTitle || "file"}
                    kind={target.source.sheet && !relPath ? "spreadsheet" : undefined}
                    size="sm"
                  />
                  <span className="min-w-0 truncate">
                    {docTitle || target.source.file_id || target.source.source_uri || "—"}
                  </span>
                </span>
              }
              extra={
                <div className="flex max-w-full flex-wrap items-center gap-1.5">
                  {target.source.page !== undefined && (
                    <ToneBadge tone="info" className="tone-tabular">
                      {td("tables.ext.sourcePageAnchor", { page: target.source.page })}
                    </ToneBadge>
                  )}
                  {target.source.sheet && (
                    <ToneBadge tone="success">
                      {t("tables.sourceViewer.sheetBadge", { sheet: target.source.sheet })}
                    </ToneBadge>
                  )}
                  {target.source.row !== undefined && (
                    <ToneBadge tone="neutral" className="tone-tabular">
                      {t("tables.sourceViewer.rowBadge", { row: target.source.row })}
                    </ToneBadge>
                  )}
                  {confidencePct !== null && (
                    <div className="inline-flex items-center gap-1.5">
                      <ToneProgressRing
                        value={confidencePct}
                        max={100}
                        size="sm"
                        tone={
                          confidencePct < 75
                            ? "destructive"
                            : confidencePct < 85
                              ? "warning"
                              : "success"
                        }
                        label={t("tables.confidence", { pct: confidencePct })}
                        locale={toneLocale}
                      />
                      <span
                        className={toneCn(
                          "font-sans tone-tabular text-[length:var(--tone-text-xs)] font-medium",
                          confidencePct < 75
                            ? "text-[var(--tone-danger-ink)]"
                            : confidencePct < 85
                              ? "text-[var(--tone-warning-ink)]"
                              : "text-[var(--tone-ink-secondary)]",
                        )}
                      >
                        {t("tables.confidence", { pct: confidencePct })}
                      </span>
                    </div>
                  )}
                </div>
              }
              items={[
                {
                  id: "target-cell",
                  label: `${target.rowLabel} · ${target.fieldName}`,
                  value: (
                    <span
                      className={toneCn(
                        "tone-tabular font-semibold",
                        isCritical
                          ? "text-[var(--tone-danger-ink)]"
                          : isWarning
                            ? "text-[var(--tone-warning-ink)]"
                            : "text-[var(--tone-ink)]",
                      )}
                    >
                      {target.cellDisplayValue}
                    </span>
                  ),
                },
              ]}
            />

            {snippet && (
              <ToneCallout
                tone={isCritical ? "destructive" : isWarning ? "warning" : "neutral"}
                title={null}
                locale={toneLocale}
                action={
                  <ToneCopyButton
                    value={snippet}
                    variant="ghost"
                    size="icon-sm"
                    locale={toneLocale}
                  />
                }
                className="tn-prose-cjk"
              >
                {snippet}
              </ToneCallout>
            )}
          </div>
          <ToneSeparator />

          {/* Real Document Preview Surface */}
          {isPdf && pdfEmbedUrl ? (
            <div className="min-w-0 space-y-2.5">
              <ToneToolbar
                wrap
                ariaLabel={t("tables.sourceViewer.title")}
                locale={toneLocale}
                className="w-full justify-between gap-y-1.5"
              >
                <ToneToolbarGroup className="flex-wrap">
                  {!isAnchorPage && (
                    <>
                      <ToneToolbarButton size="sm" onClick={() => setActivePage(anchorPage)}>
                        <LocateFixed
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("tables.sourceViewer.jumpAnchorPage")}
                      </ToneToolbarButton>
                      <ToneToolbarSeparator />
                    </>
                  )}
                  <ToneToolbarButton
                    size="icon"
                    disabled={activePage <= 1}
                    aria-label={t("tables.sourceViewer.prevPage")}
                    onClick={() => setActivePage((p) => Math.max(1, p - 1))}
                    className="tone-touch-target shrink-0"
                  >
                    <ChevronLeft
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneToolbarButton>
                  <span className="tone-tabular px-2 font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {knownTotalPages ? `${activePage} / ${knownTotalPages}` : `p.${activePage}`}
                  </span>
                  <ToneToolbarButton
                    size="icon"
                    disabled={knownTotalPages !== null && activePage >= knownTotalPages}
                    aria-label={t("tables.sourceViewer.nextPage")}
                    onClick={() =>
                      setActivePage((p) =>
                        knownTotalPages ? Math.min(knownTotalPages, p + 1) : p + 1,
                      )
                    }
                    className="tone-touch-target shrink-0"
                  >
                    <ChevronRight
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneToolbarButton>
                </ToneToolbarGroup>

                <ToneToolbarLink
                  href={pdfEmbedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0"
                >
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("tables.ext.sourceOpenInTab")}
                </ToneToolbarLink>
              </ToneToolbar>

              {pdfPageImageUrl && !pdfPageImageFailed && bbox && boxStyle ? (
                <div className="tone-scrollbar max-h-[60dvh] w-full max-w-full overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] sm:max-h-[460px]">
                  <div className="relative mx-auto w-full">
                    <img
                      key={`${pdfPageImageUrl}:${previewRetryTick}`}
                      src={pdfPageImageUrl}
                      alt={docTitle || "PDF page preview"}
                      onError={() => setPdfPageImgFailedKey(pdfPageKey)}
                      className="block h-auto w-full object-contain"
                    />
                    {isAnchorPage && (
                      <div
                        data-testid="source-bbox-overlay"
                        style={boxStyle}
                        className={toneCn(
                          "pointer-events-none absolute rounded-[var(--tone-radius-sm)] transition-opacity duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
                          isCritical
                            ? "bg-[var(--tone-danger-solid)]/20 shadow-[inset_0_0_0_2px_var(--tone-danger)]"
                            : "bg-[var(--tone-warning-solid)]/25 shadow-[inset_0_0_0_2px_var(--tone-warning)]",
                        )}
                      >
                        <div
                          className={toneCn(
                            "tone-tabular absolute inline-flex max-w-[min(220px,calc(100vw-4rem))] items-center gap-1 truncate rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 font-sans text-[length:var(--tone-text-xs)] font-semibold",
                            bbox.leftPct > 55 ? "right-0" : "left-0",
                            bbox.topPct < 8 ? "top-1" : "-top-6",
                            isCritical
                              ? "bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)]"
                              : "bg-[var(--tone-warning-solid)] text-[var(--tone-ink-on-warning)]",
                          )}
                        >
                          {isCritical && (
                            <AlertTriangle
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                          <span className="truncate">{target.cellDisplayValue}</span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ) : showPdfFallback ? (
                <ToneEmptyState
                  compact
                  icon={<FileTypeIcon fileName={relPath || docTitle || "doc.pdf"} size="lg" />}
                  title={docTitle || "PDF"}
                  description={td("tables.ext.sourcePdfFallback")}
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <ToneButton variant="ghost" size="sm" onClick={handleRetryPreview}>
                        <RefreshCw
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("tables.sourceViewer.retryPreview")}
                      </ToneButton>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        render={<a href={pdfEmbedUrl} target="_blank" rel="noopener noreferrer" />}
                      >
                        <ExternalLink
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {td("tables.ext.sourceOpenInTab")}
                      </ToneButton>
                    </div>
                  }
                />
              ) : (
                <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                  <iframe
                    key={`${pdfEmbedUrl}:${previewRetryTick}`}
                    src={pdfEmbedUrl}
                    title={docTitle || "PDF source preview"}
                    onError={() => setPdfFallbackKey(targetKey)}
                    className="h-[55dvh] min-h-[280px] w-full border-0 bg-[var(--tone-bg-surface)] sm:h-[460px]"
                  />
                </div>
              )}
            </div>
          ) : isImage && downloadUrl && !imageFailed ? (
            <div className="min-w-0 space-y-2.5">
              <ToneToolbar
                wrap
                ariaLabel={t("tables.sourceViewer.zoomLabel")}
                locale={toneLocale}
                className="w-full justify-between gap-y-1.5"
              >
                <ToneToolbarGroup className="min-w-0 flex-1">
                  <ToneToolbarButton
                    size="icon"
                    disabled={imageZoom <= 50}
                    aria-label={t("tables.sourceViewer.zoomOut")}
                    onClick={() => setImageZoom(imageZoom - 25)}
                    className="tone-touch-target shrink-0"
                  >
                    <ZoomOut
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneToolbarButton>
                  <div className="min-w-[80px] max-w-[200px] flex-1 px-1">
                    <ToneSlider
                      value={imageZoom}
                      onValueChange={setImageZoom}
                      min={50}
                      max={250}
                      step={5}
                      showValue={false}
                      formatValue={(v) => `${v}%`}
                      aria-label={t("tables.sourceViewer.zoomLabel")}
                      locale={toneLocale}
                    />
                  </div>
                  <ToneToolbarButton
                    size="icon"
                    disabled={imageZoom >= 250}
                    aria-label={t("tables.sourceViewer.zoomIn")}
                    onClick={() => setImageZoom(imageZoom + 25)}
                    className="tone-touch-target shrink-0"
                  >
                    <ZoomIn
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneToolbarButton>
                </ToneToolbarGroup>

                <ToneToolbarGroup className="shrink-0">
                  <span className="font-sans tone-tabular px-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                    {imageZoom}%
                  </span>
                  {imageZoom !== 100 && (
                    <>
                      <ToneToolbarSeparator />
                      <ToneToolbarButton size="sm" onClick={() => setImageZoom(100)}>
                        {t("tables.sourceViewer.zoomReset")}
                      </ToneToolbarButton>
                    </>
                  )}
                </ToneToolbarGroup>
              </ToneToolbar>

              <div className="tone-scrollbar max-h-[60dvh] w-full max-w-full overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] sm:max-h-[460px]">
                <div className="relative mx-auto" style={{ width: `${imageZoom}%` }}>
                  <img
                    key={`${downloadUrl}:${previewRetryTick}`}
                    src={downloadUrl}
                    alt={docTitle || "source preview"}
                    onError={() => setImageErrorKey(targetKey)}
                    className="block h-auto w-full object-contain"
                  />
                  {bbox && boxStyle && (
                    <div
                      data-testid="source-bbox-overlay"
                      style={boxStyle}
                      className={toneCn(
                        "pointer-events-none absolute rounded-[var(--tone-radius-sm)] transition-opacity duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
                        isCritical
                          ? "bg-[var(--tone-danger-solid)]/20 shadow-[inset_0_0_0_2px_var(--tone-danger)]"
                          : "bg-[var(--tone-warning-solid)]/25 shadow-[inset_0_0_0_2px_var(--tone-warning)]",
                      )}
                    >
                      <div
                        className={toneCn(
                          "tone-tabular absolute inline-flex max-w-[min(220px,calc(100vw-4rem))] items-center gap-1 truncate rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 font-sans text-[length:var(--tone-text-xs)] font-semibold",
                          bbox.leftPct > 55 ? "right-0" : "left-0",
                          bbox.topPct < 8 ? "top-1" : "-top-6",
                          isCritical
                            ? "bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)]"
                            : "bg-[var(--tone-warning-solid)] text-[var(--tone-ink-on-warning)]",
                        )}
                      >
                        {isCritical && (
                          <AlertTriangle
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        <span className="truncate">{target.cellDisplayValue}</span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : isImage && downloadUrl && imageFailed ? (
            <ToneEmptyState
              compact
              icon={<FileTypeIcon fileName={relPath || docTitle || "image.png"} size="lg" />}
              title={t("tables.sourceViewer.imageErrorTitle")}
              description={t("tables.sourceViewer.imageErrorDesc")}
              action={
                <ToneButton variant="secondary" size="sm" onClick={handleRetryPreview}>
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.sourceViewer.retryPreview")}
                </ToneButton>
              }
            />
          ) : loadingText ? (
            <ToneCard variant="subtle" radius="md" role="status" aria-busy="true">
              <ToneCardContent className="p-3">
                <ToneSkeleton variant="text" lines={6} />
              </ToneCardContent>
            </ToneCard>
          ) : isText && textWindow ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                <span className="tone-tabular">
                  {textWindow.matchedIdx >= 0
                    ? td("tables.ext.sourceLineMatch", {
                        line: textWindow.matchedIdx + 1,
                        start: textWindow.startIdx + 1,
                        end: textWindow.endIdx,
                        total: textWindow.totalLines,
                      })
                    : td("tables.ext.sourceLineRange", {
                        start: textWindow.startIdx + 1,
                        end: textWindow.endIdx,
                        total: textWindow.totalLines,
                      })}
                </span>
              </div>
              <ToneCard variant="subtle" radius="md" className="min-w-0 max-w-full overflow-hidden">
                <ToneScrollArea
                  orientation="both"
                  maxHeight="min(55dvh, 420px)"
                  viewportClassName="p-3 font-mono text-[length:var(--tone-text-xs)] leading-relaxed text-[var(--tone-ink-secondary)]"
                >
                  {textWindow.lines.map((line, idx) => {
                    const absoluteIdx = textWindow.startIdx + idx;
                    const isExactMatch = absoluteIdx === textWindow.matchedIdx;
                    const isSnippetHit =
                      isExactMatch ||
                      (Boolean(snippet) &&
                        line.toLowerCase().includes(snippet.slice(0, 32).toLowerCase()));
                    return (
                      <div
                        key={absoluteIdx}
                        ref={isExactMatch ? matchedLineRef : undefined}
                        className={toneCn(
                          "flex gap-3 px-1.5 py-0.5",
                          isSnippetHit &&
                            "rounded-[var(--tone-radius-sm)] bg-[var(--tone-warning-soft)] font-medium text-[var(--tone-ink)]",
                        )}
                      >
                        <span className="tone-tabular w-9 shrink-0 select-none text-right text-[var(--tone-ink-faint)]">
                          {absoluteIdx + 1}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                          {line || " "}
                        </span>
                      </div>
                    );
                  })}
                </ToneScrollArea>
              </ToneCard>
            </div>
          ) : isText && textFailed ? (
            <ToneEmptyState
              compact
              icon={<FileTypeIcon fileName={relPath || docTitle || "file.txt"} size="lg" />}
              title={t("tables.sourceViewer.textErrorTitle")}
              description={t("tables.sourceViewer.textErrorDesc")}
              action={
                <ToneButton variant="secondary" size="sm" onClick={handleRetryPreview}>
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.sourceViewer.retryPreview")}
                </ToneButton>
              }
            />
          ) : (
            <ToneEmptyState
              compact
              icon={<FileTypeIcon fileName={relPath || docTitle || "file"} size="lg" />}
              title={docTitle || relPath || target.source.source_uri || "—"}
              description={!snippet ? t("tables.sourceViewer.noSnippet") : undefined}
            />
          )}
        </div>
      )}
    </ToneSheet>
  );
}
