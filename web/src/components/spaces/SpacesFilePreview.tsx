import {
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderInput,
  History,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  RefreshCw,
  Save,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAudioPlayer } from "@/components/ui/audio-player";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { TonePagination } from "@/components/ui/pagination";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { useI18n } from "@/lib/i18n";
import { useDataT } from "@/lib/api-data";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { FileContent, FileEntry, SheetPreviewResponse } from "@/types";
import { buildFileFdbUri, formatBytes, isMarkdownFile } from "./space-utils";

export type ActiveFilePreview =
  | { kind: "text"; file: FileContent }
  | { kind: "sheet"; entry: FileEntry; data: SheetPreviewResponse; offset: number }
  | { kind: "image"; entry: FileEntry }
  | { kind: "pdf"; entry: FileEntry }
  | { kind: "audio"; entry: FileEntry }
  | { kind: "video"; entry: FileEntry }
  | { kind: "binary"; entry: FileEntry };

const SHEET_PAGE_LIMIT = 50;

interface SpacesFilePreviewProps {
  spaceSlug: string;
  preview: ActiveFilePreview | null;
  loading: boolean;
  draftContent: string;
  saving: boolean;
  autoEditPath?: string | null;
  onChangeDraft: (next: string) => void;
  onSaveTextFile: () => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
  onOpenCollab: (uri: string, title: string) => void;
  onOpenRenameMove: (relPath: string) => void;
  onOpenVersions: (relPath: string) => void;
  onReindexFile: (relPath: string) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesFilePreview({
  spaceSlug,
  preview,
  loading,
  draftContent,
  saving,
  autoEditPath,
  onChangeDraft,
  onSaveTextFile,
  onLoadSheetPage,
  onOpenCollab,
  onOpenRenameMove,
  onOpenVersions,
  onReindexFile,
  onAskAiAboutFile,
  onNavigateUri,
}: SpacesFilePreviewProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const relPath =
    preview?.kind === "text" ? preview.file.rel_path : preview ? preview.entry.rel_path : "";
  const fileName = preview?.kind === "text" ? preview.file.name : preview ? preview.entry.name : "";
  const isMd = Boolean(
    preview?.kind === "text" && isMarkdownFile(preview.file.rel_path, preview.file.mime_type),
  );

  const [mdModeState, setMdModeState] = useState<{ path: string; mode: "preview" | "edit" }>({
    path: relPath,
    mode: autoEditPath && autoEditPath === relPath ? "edit" : "preview",
  });
  const defaultMdMode: "preview" | "edit" =
    autoEditPath && autoEditPath === relPath ? "edit" : "preview";
  const mdMode = mdModeState.path === relPath ? mdModeState.mode : defaultMdMode;
  const setMdMode = (mode: "preview" | "edit") => setMdModeState({ path: relPath, mode });
  const [mediaErrorPath, setMediaErrorPath] = useState<string | null>(null);
  const [pdfFallbackPath, setPdfFallbackPath] = useState<string | null>(null);

  const isDirty = preview?.kind === "text" && draftContent !== preview.file.content;
  const isTextEditing = preview?.kind === "text" && (!isMd || mdMode === "edit");

  useEffect(() => {
    if (!isTextEditing) return;
    const handleGlobalSave = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (isDirty && !saving) {
          void onSaveTextFile();
        }
      }
    };
    window.addEventListener("keydown", handleGlobalSave);
    return () => window.removeEventListener("keydown", handleGlobalSave);
  }, [isDirty, isTextEditing, onSaveTextFile, saving]);

  const downloadUrl = useMemo(
    () => (relPath ? api.getDownloadUrl(spaceSlug, relPath) : ""),
    [relPath, spaceSlug],
  );

  const fdbUri = useMemo(
    () => (relPath ? buildFileFdbUri(spaceSlug, relPath) : ""),
    [relPath, spaceSlug],
  );

  const sheetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    if (!preview || preview.kind !== "sheet") return [];
    return preview.data.sheets.map((name) => ({ value: name, label: name }));
  }, [preview]);

  const actionMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(() => {
    if (!relPath) return [];
    return [
      {
        id: "ask-ai",
        label: td("vault.ext.askAiFile"),
        icon: (
          <MessageSquarePlus
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        onSelect: () => onAskAiAboutFile(relPath),
      },
      {
        id: "collab",
        label: t("vault.collabBtn"),
        icon: <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => onOpenCollab(fdbUri, fileName),
      },
      { type: "separator" },
      {
        id: "rename-move",
        label: td("vault.ext.renameMove"),
        icon: (
          <FolderInput className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => onOpenRenameMove(relPath),
      },
      {
        id: "versions",
        label: td("vault.ext.versions"),
        icon: (
          <History className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => onOpenVersions(relPath),
      },
      {
        id: "reindex",
        label: td("vault.ext.reindex"),
        icon: (
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => onReindexFile(relPath),
      },
      { type: "separator" },
      {
        id: "download",
        label: t("vault.download"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          const a = document.createElement("a");
          a.href = downloadUrl;
          a.download = fileName;
          a.click();
        },
      },
    ];
  }, [
    downloadUrl,
    fdbUri,
    fileName,
    onAskAiAboutFile,
    onOpenCollab,
    onOpenRenameMove,
    onOpenVersions,
    onReindexFile,
    relPath,
    t,
    td,
  ]);

  if (loading) {
    return (
      <div className="space-y-3 py-4">
        <ToneSkeleton className="h-6 w-2/5" />
        <ToneSkeleton variant="text" lines={6} />
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="flex min-h-[340px] flex-1 items-center justify-center">
        <ToneEmptyState compact illustration="inbox" title={t("vault.noFileSelected")} />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3.5">
      {/* Unified Preview Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--tone-border)] pb-3">
        <div className="flex min-w-0 items-center gap-2">
          {preview.kind === "sheet" ? (
            <FileSpreadsheet
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ) : (
            <FileText
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          )}
          <span
            className="truncate font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
            title={relPath}
          >
            {relPath}
          </span>
          {preview.kind === "sheet" && (
            <ToneBadge tone="neutral" className="tone-tabular shrink-0">
              {t("vault.sheetRowsTotal", { total: preview.data.total_rows })}
            </ToneBadge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {preview.kind === "text" && isMd && (
            <ToneSegmentedControl
              size="sm"
              aria-label={fileName}
              value={mdMode}
              onChange={setMdMode}
              options={[
                { value: "preview", label: td("vault.ext.previewMode") },
                { value: "edit", label: td("vault.ext.editMode") },
              ]}
            />
          )}

          {preview.kind === "sheet" && sheetOptions.length > 1 && (
            <div className="w-36">
              <ToneSelect
                size="sm"
                value={preview.data.active_sheet}
                options={sheetOptions}
                aria-label={t("vault.sheetPreview")}
                onValueChange={(nextSheet) => void onLoadSheetPage(preview.entry, nextSheet, 0)}
              />
            </div>
          )}

          {preview.kind === "text" && (!isMd || mdMode === "edit") && (
            <ToneButton
              variant={isDirty ? "primary" : "secondary"}
              size="sm"
              loading={saving}
              disabled={!isDirty}
              onClick={() => void onSaveTextFile()}
            >
              <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("vault.saveChanges")}
            </ToneButton>
          )}

          {fdbUri && (
            <ToneCopyButton
              value={fdbUri}
              label={td("vault.ext.copyUri")}
              variant="ghost"
              size="xs"
              locale={toneLocale}
              onCopied={() => toneToast.success(td("vault.ext.copiedUri"))}
            />
          )}

          <ToneButton variant="secondary" size="sm" onClick={() => onOpenCollab(fdbUri, fileName)}>
            <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("vault.collabBtn")}
          </ToneButton>

          <ToneDropdownMenu
            items={actionMenuItems}
            locale={toneLocale}
            align="end"
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={td("vault.ext.moreActions")}
                className="tone-touch-target"
              >
                <MoreHorizontal
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
        </div>
      </div>

      {/* Preview Body by Kind */}
      {preview.kind === "text" ? (
        isMd && mdMode === "preview" ? (
          <div className="tone-scrollbar max-h-[540px] flex-1 overflow-auto pr-1">
            <SafeMarkdown content={draftContent} onNavigateUri={onNavigateUri} />
          </div>
        ) : (
          <ToneTextarea
            value={draftContent}
            onChange={(e) => onChangeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (isDirty && !saving) void onSaveTextFile();
              }
            }}
            rows={18}
            aria-label={t("vault.editorAria")}
            className="tone-scrollbar min-h-[360px] flex-1 resize-y font-mono! leading-relaxed sm:text-[length:var(--tone-text-sm)]"
          />
        )
      ) : preview.kind === "image" ? (
        <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-4">
          {mediaErrorPath === relPath ? (
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {td("vault.ext.mediaError")}
            </p>
          ) : (
            <img
              src={downloadUrl}
              alt={fileName}
              onError={() => setMediaErrorPath(relPath)}
              className="max-h-[480px] max-w-full rounded-[var(--tone-radius-sm)] object-contain"
            />
          )}
        </div>
      ) : preview.kind === "pdf" ? (
        pdfFallbackPath === relPath ? (
          <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-6 text-center">
            <FileText
              className="mb-2.5 h-6 w-6 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {td("vault.ext.pdfFallbackTitle")}
            </h4>
            <p className="mt-1 max-w-sm text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {td("vault.ext.pdfFallbackDesc")}
            </p>
            <ToneButton
              variant="secondary"
              size="sm"
              className="mt-3"
              render={<a href={downloadUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <ExternalLink
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("vault.ext.openInNewTab")}
            </ToneButton>
          </div>
        ) : (
          <div className="flex flex-1 flex-col gap-2">
            <div className="overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50">
              <iframe
                key={downloadUrl}
                src={downloadUrl}
                title={fileName}
                onError={() => setPdfFallbackPath(relPath)}
                className="h-[520px] w-full border-0 bg-[var(--tone-bg-surface)]"
              />
            </div>
            <div className="flex justify-end">
              <ToneButton
                variant="ghost"
                size="xs"
                render={<a href={downloadUrl} target="_blank" rel="noopener noreferrer" />}
              >
                <ExternalLink
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("vault.ext.openInNewTab")}
              </ToneButton>
            </div>
          </div>
        )
      ) : preview.kind === "audio" ? (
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
      ) : preview.kind === "video" ? (
        <div className="flex min-h-[300px] flex-1 items-center justify-center overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-2">
          <video
            controls
            preload="metadata"
            src={downloadUrl}
            className="max-h-[480px] w-full rounded-[var(--tone-radius-sm)]"
          />
        </div>
      ) : preview.kind === "sheet" ? (
        <div className="flex flex-1 flex-col gap-3">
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
      ) : (
        <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-6 text-center">
          <FileText
            className="mb-3 h-6 w-6 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            {t("vault.binaryPreviewTitle")}
          </h4>
          <p className="tn-prose-cjk mt-1 max-w-sm text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("vault.binaryPreviewDesc")}
          </p>
          <div className="mt-3 flex items-center gap-2">
            {preview.entry.size_bytes > 0 && (
              <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {formatBytes(preview.entry.size_bytes)}
              </span>
            )}
            <ToneButton
              variant="secondary"
              size="sm"
              render={<a href={downloadUrl} download={fileName} />}
            >
              <Download
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("vault.download")}
            </ToneButton>
          </div>
        </div>
      )}
    </div>
  );
}
