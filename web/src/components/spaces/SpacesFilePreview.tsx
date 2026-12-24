import {
  AlertTriangle,
  ChevronDown,
  Download,
  ExternalLink,
  FolderInput,
  GitBranch,
  History,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  RefreshCw,
  Save,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api, isAbortError } from "@/api";
import { EcosystemLogo, hasBuiltinLogo } from "@/components/ProviderLogo";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneContextTray, type ToneContextItem } from "@/components/tone/context-tray";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAudioPlayer } from "@/components/ui/audio-player";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { type FileIconStatus, FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneLightbox } from "@/components/ui/lightbox";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { TonePagination } from "@/components/ui/pagination";
import { ToneProse } from "@/components/ui/prose";
import { ToneScrollArea } from "@/components/ui/scroll-area";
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
import { SpacesVaultIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { type GitFileBlob, useDataT } from "@/lib/api-data";
import { type KBRefinedResponse, type KBReindexRequest, apiKb } from "@/lib/api-kb";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { FileContent, FileEntry, GitRepository, SheetPreviewResponse } from "@/types";
import { buildFileFdbUri, formatBytes, isMarkdownFile } from "./space-utils";

export type ActiveFilePreview =
  | { kind: "text"; file: FileContent; sha256?: string; refineryStatus?: string }
  | {
      kind: "sheet";
      entry: FileEntry;
      data: SheetPreviewResponse;
      offset: number;
      sha256?: string;
      refineryStatus?: string;
    }
  | { kind: "image"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "pdf"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "audio"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "video"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "binary"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "git-blob"; repo: GitRepository; blob: GitFileBlob };

type PreviewViewTab = "original" | "parsed" | "chunks";

const SHEET_PAGE_LIMIT = 50;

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

function mapRefineryStatusToIconStatus(status?: string): FileIconStatus | null {
  switch (status) {
    case "pending":
      return "pending";
    case "queued":
      return "queued";
    case "parsing":
      return "parsing";
    case "indexed":
    case "ready":
      return "indexed";
    case "partial":
      return "partial";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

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
  onReindexFile: (relPath: string, tier?: KBReindexRequest["tier"]) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onRevealPath?: (dirPath: string) => void;
  onOpenGitRepo?: (repoId: string) => void;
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
  onRevealPath,
  onOpenGitRepo,
  onNavigateUri,
}: SpacesFilePreviewProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const isZh = toneLocale === "zh";
  const { refineryEnabled, ragChunksEnabled, isExtensionEnabled } = useShellCapabilities();
  const collabEnabled = isExtensionEnabled("mod-collab", ["ext-collab", "collab"]);

  const isGitBlob = preview?.kind === "git-blob";
  const relPath =
    preview?.kind === "text"
      ? preview.file.rel_path
      : preview?.kind === "git-blob"
        ? preview.blob.path
        : preview
          ? preview.entry.rel_path
          : "";
  const fileName =
    preview?.kind === "text"
      ? preview.file.name
      : preview?.kind === "git-blob"
        ? (preview.blob.path.split("/").pop() ?? preview.blob.path)
        : preview
          ? preview.entry.name
          : "";
  const mimeType =
    preview?.kind === "text"
      ? preview.file.mime_type
      : preview?.kind === "git-blob"
        ? ""
        : preview
          ? preview.entry.mime_type
          : "";
  const fileSha256 = preview && preview.kind !== "git-blob" ? preview.sha256 : undefined;
  const entryRefineryStatus =
    preview && preview.kind !== "git-blob" ? preview.refineryStatus : undefined;

  const isMd = Boolean(
    preview?.kind === "text" && isMarkdownFile(preview.file.rel_path, preview.file.mime_type),
  );

  // 3-mode view toggle: Original / Parsed Markdown / Chunks
  const [viewTabState, setViewTabState] = useState<{ path: string; tab: PreviewViewTab }>({
    path: relPath,
    tab: "original",
  });
  const rawViewTab: PreviewViewTab =
    !isGitBlob && viewTabState.path === relPath ? viewTabState.tab : "original";
  const viewTab: PreviewViewTab =
    rawViewTab === "parsed" && !refineryEnabled
      ? "original"
      : rawViewTab === "chunks" && !ragChunksEnabled
        ? "original"
        : rawViewTab;
  const setViewTab = (tab: PreviewViewTab) => setViewTabState({ path: relPath, tab });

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
  const [lightboxOpen, setLightboxOpen] = useState(false);

  // Refined content & chunks state
  const [refinedState, setRefinedState] = useState<{
    key: string;
    data: KBRefinedResponse | null;
    error: string | null;
  }>({ key: "", data: null, error: null });
  const [refinedTick, setRefinedTick] = useState(0);
  const [reindexing, setReindexing] = useState(false);
  const [nativeOpening, setNativeOpening] = useState(false);

  const refinedFormat: "markdown" | "chunks" = viewTab === "chunks" ? "chunks" : "markdown";
  const currentRefinedKey = `${spaceSlug}:${relPath}:${refinedFormat}:${refinedTick}`;
  const shouldLoadRefined =
    Boolean(relPath) &&
    !isGitBlob &&
    ((viewTab === "parsed" && refineryEnabled) || (viewTab === "chunks" && ragChunksEnabled));

  // Strictly lazy: only fetch `/refined` when the user actively opens the `parsed` or `chunks` tab
  // and the corresponding `ext-refinery` / `ext-rag-pgvector` capability is enabled.
  useEffect(() => {
    if (!shouldLoadRefined) return;
    let active = true;
    const controller = new AbortController();
    const key = currentRefinedKey;

    apiKb
      .getRefinedFile(spaceSlug, relPath, refinedFormat, { signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setRefinedState({ key, data: res, error: null });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setRefinedState((prev) => ({
          key,
          data: prev.key.startsWith(`${spaceSlug}:${relPath}:`) ? prev.data : null,
          error: formatHumanError(err, t, "humanError.unknown").message,
        }));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [currentRefinedKey, refinedFormat, relPath, shouldLoadRefined, spaceSlug, t]);

  const refinedLoading = Boolean(shouldLoadRefined && refinedState.key !== currentRefinedKey);
  const refinedData =
    (refineryEnabled || ragChunksEnabled) && refinedState.key.startsWith(`${spaceSlug}:${relPath}:`)
      ? refinedState.data
      : null;
  const refinedError =
    shouldLoadRefined && refinedState.key === currentRefinedKey ? refinedState.error : null;
  const effectiveRefineryStatus = refineryEnabled
    ? refinedData?.refinery_status || entryRefineryStatus
    : undefined;

  const isDirty = preview?.kind === "text" && draftContent !== preview.file.content;
  const isTextEditing =
    viewTab === "original" && preview?.kind === "text" && (!isMd || mdMode === "edit");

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
    () => (relPath && !isGitBlob ? api.getDownloadUrl(spaceSlug, relPath) : ""),
    [isGitBlob, relPath, spaceSlug],
  );

  const fdbUri = useMemo(() => {
    if (preview?.kind === "git-blob") return preview.blob.source_uri || "";
    return relPath ? buildFileFdbUri(spaceSlug, relPath) : "";
  }, [preview, relPath, spaceSlug]);

  const desktopBridge = getDesktopBridge();
  const canNativeOpen =
    !isGitBlob && Boolean(downloadUrl) && typeof desktopBridge?.cacheAndOpenFile === "function";

  const handleNativeOpen = useCallback(async () => {
    if (!canNativeOpen || !desktopBridge?.cacheAndOpenFile || nativeOpening || !downloadUrl) return;
    setNativeOpening(true);
    try {
      const absoluteUrl = new URL(downloadUrl, window.location.origin).toString();
      await desktopBridge.cacheAndOpenFile({
        url: absoluteUrl,
        filename: fileName,
        sha256: fileSha256,
      });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "humanError.unknown").message);
    } finally {
      setNativeOpening(false);
    }
  }, [canNativeOpen, desktopBridge, downloadUrl, fileName, fileSha256, nativeOpening, t]);

  const handleReindexWithTier = useCallback(
    async (tier: KBReindexRequest["tier"], ocr?: boolean) => {
      if (!refineryEnabled || !relPath || isGitBlob || reindexing) return;
      setReindexing(true);
      try {
        await apiKb.reindexFile(spaceSlug, { path: relPath, tier, force: true, ocr });
        toneToast.success(isZh ? "已提交重新解析任务" : "Reindex job queued");
        onReindexFile(relPath, tier);
        setRefinedTick((n) => n + 1);
      } catch {
        // Fallback to parent reindex handler on older backend
        onReindexFile(relPath, tier);
      } finally {
        setReindexing(false);
      }
    },
    [isGitBlob, isZh, onReindexFile, refineryEnabled, reindexing, relPath, spaceSlug],
  );

  const reindexMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "tier-auto",
        label: isZh ? "自动识别（推荐）" : "Automatic (Recommended)",
        onSelect: () => void handleReindexWithTier("auto"),
      },
      {
        id: "tier-builtin",
        label: isZh ? "快速文本提取" : "Fast text extraction",
        onSelect: () => void handleReindexWithTier("tier0_builtin"),
      },
      {
        id: "tier-sidecar",
        label: isZh ? "高精度扫描件识别" : "High-precision scan recognition",
        onSelect: () => void handleReindexWithTier("tier1_sidecar", true),
      },
      {
        id: "tier-vlm",
        label: isZh ? "深度图文识别" : "Deep visual document recognition",
        onSelect: () => void handleReindexWithTier("tier2_vlm", true),
      },
    ],
    [handleReindexWithTier, isZh],
  );

  const sheetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    if (!preview || preview.kind !== "sheet") return [];
    return preview.data.sheets.map((name) => ({ value: name, label: name }));
  }, [preview]);

  const breadcrumbItems = useMemo<ReadonlyArray<ToneBreadcrumbItem>>(() => {
    if (!relPath) return [];
    const segs = relPath.split("/").filter(Boolean);
    return segs.map((seg, idx) => {
      const isLast = idx === segs.length - 1;
      const dirPath = segs.slice(0, idx + 1).join("/");
      return {
        label: seg,
        onClick: !isLast && !isGitBlob && onRevealPath ? () => onRevealPath(dirPath) : undefined,
      };
    });
  }, [isGitBlob, onRevealPath, relPath]);

  const actionMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(() => {
    if (!relPath || isGitBlob) return [];
    const items: ToneDropdownMenuItem[] = [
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
    ];
    if (collabEnabled) {
      items.push({
        id: "collab",
        label: t("vault.collabBtn"),
        icon: <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => onOpenCollab(fdbUri, fileName),
      });
    }
    items.push(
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
    );
    if (refineryEnabled) {
      items.push({
        id: "reindex",
        label: td("vault.ext.reindex"),
        icon: (
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void handleReindexWithTier("auto"),
      });
    }
    items.push(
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
    );
    return items;
  }, [
    collabEnabled,
    downloadUrl,
    fdbUri,
    fileName,
    handleReindexWithTier,
    isGitBlob,
    onAskAiAboutFile,
    onOpenCollab,
    onOpenRenameMove,
    onOpenVersions,
    refineryEnabled,
    relPath,
    t,
    td,
  ]);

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

  const previewModeOptions = useMemo(() => {
    const opts: Array<{ value: PreviewViewTab; label: string }> = [
      { value: "original", label: isZh ? "原文" : "Original" },
    ];
    if (refineryEnabled) {
      opts.push({ value: "parsed", label: isZh ? "纯文本内容" : "Extracted text" });
    }
    if (ragChunksEnabled && !refineryEnabled) {
      opts.push({ value: "chunks", label: isZh ? "索引片段" : "Segments" });
    }
    return opts;
  }, [isZh, ragChunksEnabled, refineryEnabled]);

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
        <ToneEmptyState
          compact
          illustration={<SpacesVaultIllustration size="md" animated />}
          title={t("vault.noFileSelected")}
        />
      </div>
    );
  }

  const iconStatus = refineryEnabled
    ? mapRefineryStatusToIconStatus(effectiveRefineryStatus)
    : null;

  const showDiagnosticBar =
    refineryEnabled &&
    !isGitBlob &&
    (viewTab !== "original" ||
      Boolean(refinedData?.refinery_error) ||
      Boolean(refinedData?.refinery_warnings.length) ||
      Boolean(refinedData?.needs_ocr) ||
      effectiveRefineryStatus === "partial" ||
      effectiveRefineryStatus === "failed" ||
      effectiveRefineryStatus === "parsing" ||
      effectiveRefineryStatus === "queued");

  return (
    <div className="flex h-full min-w-0 max-w-full flex-col gap-3">
      {/* Unified Preview Header */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--tone-border)] pb-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <FileTypeIcon
            fileName={fileName}
            mimeType={mimeType}
            size="lg"
            status={iconStatus}
            showIndexedBadge={refineryEnabled}
          />
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2">
              <span
                className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
                title={relPath}
              >
                {fileName}
              </span>
              {preview.kind === "sheet" && (
                <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                  {t("vault.sheetRowsTotal", { total: preview.data.total_rows })}
                </ToneBadge>
              )}
              {preview.kind === "git-blob" && (
                <ToneBadge tone="info" className="shrink-0">
                  <GitBranch
                    className="mr-1 h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {preview.repo.name}@{preview.blob.ref || preview.repo.default_ref || "main"}
                </ToneBadge>
              )}
            </div>
            {breadcrumbItems.length > 0 && (
              <ToneBreadcrumb items={breadcrumbItems} locale={toneLocale} />
            )}
          </div>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {!isGitBlob && previewModeOptions.length > 1 && (
            <div className="max-w-full overflow-x-auto">
              <ToneSegmentedControl
                size="sm"
                aria-label={isZh ? "预览视图模式" : "Preview mode"}
                value={viewTab}
                onChange={setViewTab}
                options={previewModeOptions}
              />
            </div>
          )}

          {viewTab === "original" && preview.kind === "text" && isMd && (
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

          {viewTab === "original" && preview.kind === "sheet" && sheetOptions.length > 1 && (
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

          {viewTab === "original" && preview.kind === "text" && (!isMd || mdMode === "edit") && (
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

          {canNativeOpen && (
            <ToneButton
              variant="secondary"
              size="sm"
              loading={nativeOpening}
              onClick={() => void handleNativeOpen()}
            >
              <ExternalLink
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "本机应用打开" : "Open in Native App"}
            </ToneButton>
          )}

          {!isGitBlob && refineryEnabled && (
            <ToneDropdownMenu
              items={reindexMenuItems}
              locale={toneLocale}
              align="end"
              trigger={
                <ToneButton variant="secondary" size="sm" loading={reindexing}>
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "重新解析" : "Reindex"}
                  <ChevronDown
                    className="h-3 w-3 opacity-70"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              }
            />
          )}

          {preview.kind === "git-blob" && onOpenGitRepo && (
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => onOpenGitRepo(preview.repo.id)}
            >
              <GitBranch
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "管理仓库" : "Manage Repo"}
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

          {!isGitBlob && collabEnabled && (
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => onOpenCollab(fdbUri, fileName)}
            >
              <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("vault.collabBtn")}
            </ToneButton>
          )}

          {!isGitBlob && (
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
          )}
        </div>
      </div>

      {/* L0 Human-Friendly Actionable Notices (only when attention is needed) */}
      {showDiagnosticBar &&
        (refinedData?.needs_ocr ||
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
                onClick={() => void handleReindexWithTier("tier1_sidecar", true)}
              >
                {isZh ? "识别扫描件文字" : "Extract scanned text"}
              </ToneButton>
            ) : (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={reindexing}
                onClick={() => void handleReindexWithTier("auto")}
              >
                {isZh ? "重新提取" : "Retry extraction"}
              </ToneButton>
            )}
          </ToneCard>
        )}

      {/* L2 Technical Parsing & Index Details (Collapsed by default) */}
      {showDiagnosticBar && (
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
                {isZh
                  ? `${refinedData.chunks_count} 段索引`
                  : `${refinedData.chunks_count} segments`}
              </span>
            )}
            {refinedData?.ocr_applied && (
              <ToneBadge tone="ai">{isZh ? "已启用文字识别" : "Text recognition"}</ToneBadge>
            )}
            {ragChunksEnabled && (
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() => setViewTab(viewTab === "chunks" ? "parsed" : "chunks")}
              >
                {viewTab === "chunks"
                  ? isZh
                    ? "返回纯文本"
                    : "Back to text"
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
      )}

      {/* Extracted Text View */}
      {!isGitBlob && refineryEnabled && viewTab === "parsed" ? (
        refinedLoading && !refinedData ? (
          <div className="space-y-2.5 py-4">
            <ToneSkeleton className="h-5 w-1/3" />
            <ToneSkeleton variant="text" lines={6} />
          </div>
        ) : refinedData?.markdown ? (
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
        ) : (
          <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50 p-6">
            <ToneEmptyState
              compact
              icon={
                <FileTypeIcon
                  fileName={fileName}
                  mimeType={mimeType}
                  size="lg"
                  status={iconStatus}
                />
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
                  onClick={() => void handleReindexWithTier("auto")}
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
        )
      ) : !isGitBlob && ragChunksEnabled && viewTab === "chunks" ? (
        /* L2 Indexed Segments Provenance View */
        refinedLoading && !refinedData?.chunks ? (
          <div className="space-y-2.5 py-4">
            <ToneSkeleton className="h-5 w-1/3" />
            <ToneSkeleton variant="text" lines={6} />
          </div>
        ) : refinedData?.chunks && refinedData.chunks.length > 0 ? (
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
        ) : (
          <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/50 p-6 text-center">
            <ToneEmptyState
              compact
              illustration="empty"
              title={
                refinedError || (isZh ? "暂无分块索引数据" : "No indexed chunks available yet")
              }
            />
          </div>
        )
      ) : preview.kind === "git-blob" ? (
        /* Git Blob Read-Only Code Preview */
        <ToneCard variant="subtle" radius="md" className="flex flex-1 flex-col overflow-hidden">
          {preview.blob.is_binary ? (
            <div className="flex min-h-[260px] flex-1 flex-col items-center justify-center p-6">
              <ToneEmptyState
                compact
                icon={<FileTypeIcon fileName={fileName} size="lg" />}
                title={
                  isZh
                    ? "二进制 Git 文件暂不支持文本预览"
                    : "Binary Git object cannot be previewed as text"
                }
                description={
                  preview.blob.size_bytes > 0 ? formatBytes(preview.blob.size_bytes) : undefined
                }
              />
            </div>
          ) : isMarkdownFile(preview.blob.path) ? (
            <ToneScrollArea
              maxHeight={560}
              className="flex-1 bg-[var(--tone-bg-surface)]"
              viewportClassName="min-w-0 p-4"
            >
              <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
                <SafeMarkdown content={preview.blob.content} onNavigateUri={onNavigateUri} />
              </div>
            </ToneScrollArea>
          ) : (
            <ToneCodeBlock
              code={preview.blob.content}
              title={preview.blob.path}
              showLineNumbers
              maxHeight={560}
              locale={toneLocale}
              className="rounded-none border-0"
            />
          )}
        </ToneCard>
      ) : preview.kind === "text" ? (
        isMd && mdMode === "preview" ? (
          <ToneScrollArea
            maxHeight={540}
            className="min-w-0 flex-1"
            viewportClassName="min-w-0 pr-1"
          >
            <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
              <SafeMarkdown content={draftContent} onNavigateUri={onNavigateUri} />
            </div>
          </ToneScrollArea>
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
            <ToneEmptyState compact illustration="error" title={td("vault.ext.mediaError")} />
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
      ) : preview.kind === "pdf" ? (
        pdfFallbackPath === relPath ? (
          <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 p-6 text-center">
            <FileTypeIcon fileName={fileName} mimeType={mimeType} size="lg" className="mb-3" />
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
      ) : (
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
            {refineryEnabled && refinedData?.markdown && (
              <ToneButton variant="secondary" size="sm" onClick={() => setViewTab("parsed")}>
                {isZh ? "查看纯文本内容" : "View Extracted Text"}
              </ToneButton>
            )}
            {canNativeOpen && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={nativeOpening}
                onClick={() => void handleNativeOpen()}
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
