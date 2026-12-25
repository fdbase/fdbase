import { Download, ExternalLink } from "lucide-react";
import { useState } from "react";

import { ToneAudioPlayer } from "@/components/ui/audio-player";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { type FileIconStatus, FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneLightbox } from "@/components/ui/lightbox";
import { TonePagination } from "@/components/ui/pagination";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { FileEntry, SheetPreviewResponse } from "@/types";
import { formatBytes } from "./space-utils";

const SHEET_PAGE_LIMIT = 50;

export type MediaFilePreview =
  | { kind: "sheet"; entry: FileEntry; data: SheetPreviewResponse; offset: number }
  | { kind: "image"; entry: FileEntry }
  | { kind: "pdf"; entry: FileEntry; page?: number }
  | { kind: "audio"; entry: FileEntry }
  | { kind: "video"; entry: FileEntry }
  | { kind: "binary"; entry: FileEntry };

export interface SpacesMediaPreviewProps {
  preview: MediaFilePreview;
  fileName: string;
  relPath: string;
  mimeType: string;
  downloadUrl: string;
  iconStatus: FileIconStatus | null;
  refineryEnabled: boolean;
  hasParsedMarkdown: boolean;
  canNativeOpen: boolean;
  nativeOpening: boolean;
  onOpenParsedTab: () => void;
  onNativeOpen: () => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
}

export function SpacesMediaPreview({
  preview,
  fileName,
  relPath,
  mimeType,
  downloadUrl,
  iconStatus,
  refineryEnabled,
  hasParsedMarkdown,
  canNativeOpen,
  nativeOpening,
  onOpenParsedTab,
  onNativeOpen,
  onLoadSheetPage,
}: SpacesMediaPreviewProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const [mediaErrorPath, setMediaErrorPath] = useState<string | null>(null);
  const [pdfFallbackPath, setPdfFallbackPath] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  if (preview.kind === "image") {
    return (
      <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-4">
        {mediaErrorPath === relPath ? (
          <ToneEmptyState compact illustration="error" title={t("vault.ext.mediaError")} />
        ) : (
          <>
            <ToneButton
              variant="ghost"
              size="sm"
              onClick={() => setLightboxOpen(true)}
              aria-label={isZh ? `放大查看 ${fileName}` : `Zoom ${fileName}`}
              className="h-auto max-w-full cursor-zoom-in p-0 hover:bg-transparent"
            >
              <img
                src={downloadUrl}
                alt={fileName}
                onError={() => setMediaErrorPath(relPath)}
                className="max-h-[480px] max-w-full rounded-[var(--tone-radius-sm)] object-contain"
              />
            </ToneButton>
            <ToneLightbox
              open={lightboxOpen}
              onClose={() => setLightboxOpen(false)}
              locale={toneLocale}
              items={[
                {
                  src: downloadUrl,
                  alt: fileName,
                  title: fileName,
                  downloadUrl,
                  downloadName: fileName,
                },
              ]}
            />
          </>
        )}
      </div>
    );
  }

  if (preview.kind === "pdf") {
    const pdfSrc =
      typeof preview.page === "number" && preview.page > 0
        ? `${downloadUrl}#page=${preview.page}`
        : downloadUrl;
    if (pdfFallbackPath === relPath) {
      return (
        <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-6 text-center">
          <FileTypeIcon fileName={fileName} mimeType={mimeType} size="lg" className="mb-3" />
          <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            {t("vault.ext.pdfFallbackTitle")}
          </h4>
          <p className="mt-1 max-w-sm text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("vault.ext.pdfFallbackDesc")}
          </p>
          <ToneButton
            variant="secondary"
            size="sm"
            className="mt-3"
            render={<a href={pdfSrc} target="_blank" rel="noopener noreferrer" />}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("vault.ext.openInNewTab")}
          </ToneButton>
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col gap-2">
        <div className="overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50">
          <iframe
            key={pdfSrc}
            src={pdfSrc}
            title={fileName}
            onError={() => setPdfFallbackPath(relPath)}
            className="h-[520px] w-full border-0 bg-[var(--tone-bg-surface)]"
          />
        </div>
        <div className="flex justify-end">
          <ToneButton
            variant="ghost"
            size="xs"
            render={<a href={pdfSrc} target="_blank" rel="noopener noreferrer" />}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("vault.ext.openInNewTab")}
          </ToneButton>
        </div>
      </div>
    );
  }

  if (preview.kind === "audio") {
    return (
      <div className="flex min-h-[240px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-4 sm:p-6">
        <ToneAudioPlayer
          key={downloadUrl}
          src={downloadUrl}
          title={fileName}
          subtitle={
            preview.entry.size_bytes > 0 ? formatBytes(preview.entry.size_bytes) : undefined
          }
          locale={toneLocale}
          className="max-w-lg border-0! shadow-none!"
        />
      </div>
    );
  }

  if (preview.kind === "video") {
    return (
      <div className="flex min-h-[300px] flex-1 items-center justify-center overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-2">
        <video
          controls
          preload="metadata"
          src={downloadUrl}
          className="max-h-[480px] w-full rounded-[var(--tone-radius-sm)]"
        />
      </div>
    );
  }

  if (preview.kind === "sheet") {
    return (
      <div className="flex min-w-0 max-w-full flex-1 flex-col gap-3">
        {preview.data.headers.length === 0 && preview.data.rows.length === 0 ? (
          <div className="flex min-h-[240px] flex-1 items-center justify-center">
            <ToneEmptyState compact illustration="empty" title={t("vault.sheetEmpty")} />
          </div>
        ) : (
          <ToneTable
            bordered={false}
            density="compact"
            stickyHeader
            wrapperClassName="max-h-[440px] flex-1 rounded-[var(--tone-radius-md)]"
            className="text-[length:var(--tone-text-sm)]"
          >
            <ToneTableHeader>
              <ToneTableRow className="hover:bg-transparent">
                <ToneTableHead className="w-12 border-r border-[var(--tone-border-subtle)] px-2.5 py-2 text-right font-sans text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  #
                </ToneTableHead>
                {preview.data.headers.map((header, idx) => (
                  <ToneTableHead
                    key={`${header}-${idx}`}
                    className="whitespace-nowrap border-r border-[var(--tone-border-subtle)] px-3 py-2 font-medium text-[var(--tone-ink)] last:border-r-0"
                  >
                    {header || `Col ${idx + 1}`}
                  </ToneTableHead>
                ))}
              </ToneTableRow>
            </ToneTableHeader>
            <ToneTableBody>
              {preview.data.rows.map((row, rowIdx) => (
                <ToneTableRow key={rowIdx}>
                  <ToneTableCell className="tone-tabular border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/40 px-2.5 py-2 text-right font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {preview.offset + rowIdx + 1}
                  </ToneTableCell>
                  {preview.data.headers.map((_, colIdx) => {
                    const cell = row[colIdx];
                    return (
                      <ToneTableCell
                        key={colIdx}
                        className={toneCn(
                          "max-w-[220px] truncate border-r border-[var(--tone-border-subtle)] px-3 py-2 text-[var(--tone-ink-secondary)] last:border-r-0",
                          typeof cell === "number" && "font-sans tone-tabular",
                        )}
                        title={cell === null || cell === undefined ? "" : String(cell)}
                      >
                        {cell === null || cell === undefined ? "" : String(cell)}
                      </ToneTableCell>
                    );
                  })}
                </ToneTableRow>
              ))}
            </ToneTableBody>
          </ToneTable>
        )}
        {preview.data.total_rows > SHEET_PAGE_LIMIT && (
          <TonePagination
            page={Math.floor(preview.offset / SHEET_PAGE_LIMIT) + 1}
            pageCount={Math.max(1, Math.ceil(preview.data.total_rows / SHEET_PAGE_LIMIT))}
            totalItems={preview.data.total_rows}
            onPageChange={(nextPage) =>
              void onLoadSheetPage(
                preview.entry,
                preview.data.active_sheet,
                (nextPage - 1) * SHEET_PAGE_LIMIT,
              )
            }
            locale={toneLocale}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-6 text-center">
      <FileTypeIcon
        fileName={fileName}
        mimeType={mimeType}
        size="lg"
        status={iconStatus}
        className="mb-3"
      />
      <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
        {t("vault.binaryPreviewTitle")}
      </h4>
      <p className="tn-prose-cjk mt-1 max-w-sm text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
        {t("vault.binaryPreviewDesc")}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
        {preview.entry.size_bytes > 0 && (
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {formatBytes(preview.entry.size_bytes)}
          </span>
        )}
        {refineryEnabled && hasParsedMarkdown && (
          <ToneButton variant="secondary" size="sm" onClick={onOpenParsedTab}>
            {isZh ? "查看纯文本内容" : "View Extracted Text"}
          </ToneButton>
        )}
        {canNativeOpen && (
          <ToneButton
            variant="secondary"
            size="sm"
            loading={nativeOpening}
            onClick={() => void onNativeOpen()}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {isZh ? "本机应用打开" : "Open in Native App"}
          </ToneButton>
        )}
        <ToneButton
          variant="secondary"
          size="sm"
          render={<a href={downloadUrl} download={fileName} />}
        >
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("vault.download")}
        </ToneButton>
      </div>
    </div>
  );
}
