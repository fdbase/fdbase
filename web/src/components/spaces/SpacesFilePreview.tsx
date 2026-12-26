import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { type FileIconStatus, FileTypeIcon } from "@/components/ui/file-type-icon";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { SpacesVaultIllustration } from "@/components/visuals/WorkspaceIllustrations";
import type { GitFileBlob } from "@/lib/api-data";
import { type KBRefinedResponse, type KBReindexRequest, apiKb } from "@/lib/api-kb";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities, useVisibleShellSlots } from "@/shell/plugin-registry";
import type { FileContent, FileEntry, GitRepository, SheetPreviewResponse } from "@/types";
import {
  type PreviewViewTab,
  extractPreviewFileDescriptor,
  getPreviewTabSlotTitle,
  matchPreviewSlots,
  resolveDefaultPreviewTab,
  resolveEffectivePreviewTab,
} from "./preview-slot-utils";
import { buildFileFdbUri, formatBytes, isMarkdownFile } from "./space-utils";
import { SpacesFileHeader } from "./SpacesFileHeader";
import { SpacesMediaPreview } from "./SpacesMediaPreview";
import { SpacesRefinedDiagnostics, SpacesRefinedPane } from "./SpacesRefinedPane";
import type { SaveConflictState } from "./useSpacesFilePreview";

const LazyWikiEditorShell = lazy(() =>
  import("./WikiEditorShell").then((m) => ({ default: m.WikiEditorShell })),
);
const LazyWikiConflictMerge = lazy(() =>
  import("./WikiConflictMerge").then((m) => ({ default: m.WikiConflictMerge })),
);
const LazySpacesPluginPreviewPane = lazy(() =>
  import("./SpacesPluginPreviewPane").then((m) => ({ default: m.SpacesPluginPreviewPane })),
);

export type { PreviewViewTab };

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
  | { kind: "pdf"; entry: FileEntry; page?: number; sha256?: string; refineryStatus?: string }
  | { kind: "audio"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "video"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "binary"; entry: FileEntry; sha256?: string; refineryStatus?: string }
  | { kind: "git-blob"; repo: GitRepository; blob: GitFileBlob };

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

export interface SpacesFilePreviewProps {
  spaceSlug: string;
  preview: ActiveFilePreview | null;
  loading: boolean;
  draftContent: string;
  saving: boolean;
  autoEditPath?: string | null;
  conflictState?: SaveConflictState | null;
  onAcceptServerConflict?: () => void;
  onOverwriteLocalConflict?: () => Promise<void>;
  onSaveMergedConflict?: (merged: string) => Promise<void>;
  onSaveConflictAsSuggestion?: () => Promise<void>;
  onDismissConflict?: () => void;
  onChangeDraft: (next: string) => void;
  onSaveTextFile: () => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
  onOpenCollab: (uri: string, title: string) => void;
  onOpenRenameMove: (relPath: string) => void;
  onOpenVersions: (relPath: string) => void;
  onReindexFile: (relPath: string, tier?: KBReindexRequest["tier"]) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onWashFile?: (relPath: string) => void;
  onRevealPath?: (dirPath: string) => void;
  onOpenGitRepo?: (repoId: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  canWrite?: boolean;
}

export function SpacesFilePreview({
  spaceSlug,
  preview,
  loading,
  draftContent,
  saving,
  autoEditPath,
  conflictState,
  onAcceptServerConflict,
  onOverwriteLocalConflict,
  onSaveMergedConflict,
  onSaveConflictAsSuggestion,
  onDismissConflict,
  onChangeDraft,
  onSaveTextFile,
  onLoadSheetPage,
  onOpenCollab,
  onOpenRenameMove,
  onOpenVersions,
  onReindexFile,
  onAskAiAboutFile,
  onWashFile,
  onRevealPath,
  onOpenGitRepo,
  onNavigateUri,
  canWrite,
}: SpacesFilePreviewProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const { refineryEnabled, ragChunksEnabled, isExtensionEnabled } = useShellCapabilities();
  const previewTabSlots = useVisibleShellSlots("space.previewTab");
  const collabEnabled = isExtensionEnabled("mod-collab", ["ext-collab", "collab"]);

  const isGitBlob = preview?.kind === "git-blob";
  const fileDesc = useMemo(() => extractPreviewFileDescriptor(preview), [preview]);
  const relPath = fileDesc?.relPath ?? "";
  const fileName = fileDesc?.name ?? "";
  const mimeType = fileDesc?.mimeType ?? "";
  const fileSizeBytes = fileDesc?.sizeBytes ?? 0;
  const fileSha256 = fileDesc?.sha256;
  const entryRefineryStatus =
    preview && preview.kind !== "git-blob" ? preview.refineryStatus : undefined;
  const isMd = Boolean(
    preview?.kind === "text" && isMarkdownFile(preview.file.rel_path, preview.file.mime_type),
  );

  const previewKind = preview?.kind ?? null;
  const matchedPreviewSlots = useMemo(
    () => (fileDesc && relPath ? matchPreviewSlots(previewTabSlots, fileDesc) : []),
    [fileDesc, previewTabSlots, relPath],
  );
  const pluginPreviewTabs = useMemo(
    () =>
      matchedPreviewSlots.map((slot) => ({
        id: slot.id,
        label: getPreviewTabSlotTitle(slot, isZh),
      })),
    [isZh, matchedPreviewSlots],
  );
  const defaultViewTab = useMemo(
    () => resolveDefaultPreviewTab(previewKind, matchedPreviewSlots),
    [matchedPreviewSlots, previewKind],
  );

  const [viewTabState, setViewTabState] = useState<{ path: string; tab: PreviewViewTab } | null>(
    null,
  );
  const { viewTab, activePluginSlot } = resolveEffectivePreviewTab({
    isGitBlob,
    selectedTab: viewTabState && viewTabState.path === relPath ? viewTabState.tab : null,
    defaultTab: defaultViewTab,
    refineryEnabled,
    ragChunksEnabled,
    matchedSlots: matchedPreviewSlots,
  });
  const setViewTab = (tab: PreviewViewTab) => setViewTabState({ path: relPath, tab });

  const [mdModeState, setMdModeState] = useState<{ path: string; mode: "preview" | "edit" }>({
    path: relPath,
    mode: autoEditPath && autoEditPath === relPath ? "edit" : "preview",
  });
  const defaultMdMode: "preview" | "edit" =
    autoEditPath && autoEditPath === relPath ? "edit" : "preview";
  const mdMode = mdModeState.path === relPath ? mdModeState.mode : defaultMdMode;
  const setMdMode = (mode: "preview" | "edit") => setMdModeState({ path: relPath, mode });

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
        if (isDirty && !saving) void onSaveTextFile();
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
      const res = await desktopBridge.cacheAndOpenFile({
        url: absoluteUrl,
        filename: fileName,
        sha256: fileSha256,
      });
      if (res && res.ok === false) {
        const detail = (res.error || res.rawDetail || "").trim();
        const isTooLarge =
          res.errorCode === "FILE_TOO_LARGE" || /100\s*m(?:i)?b|too\s+large|exceeds/i.test(detail);
        if (isTooLarge) {
          toneToast.error(t("vault.nativeOpenTooLarge"));
        } else if (detail) {
          toneToast.error(t("vault.nativeOpenFailedDetail", { detail }));
        } else {
          toneToast.error(t("vault.nativeOpenFailed"));
        }
      }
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
        onReindexFile(relPath, tier);
      } finally {
        setReindexing(false);
      }
    },
    [isGitBlob, isZh, onReindexFile, refineryEnabled, reindexing, relPath, spaceSlug],
  );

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
    !isGitBlob &&
    ((refineryEnabled &&
      (viewTab === "parsed" ||
        viewTab === "chunks" ||
        Boolean(refinedData?.refinery_error) ||
        Boolean(refinedData?.refinery_warnings.length) ||
        Boolean(refinedData?.needs_ocr) ||
        effectiveRefineryStatus === "partial" ||
        effectiveRefineryStatus === "failed" ||
        effectiveRefineryStatus === "parsing" ||
        effectiveRefineryStatus === "queued")) ||
      (ragChunksEnabled && (viewTab === "chunks" || !refineryEnabled)));

  const activeConflict = conflictState && conflictState.path === relPath ? conflictState : null;

  return (
    <div className="flex h-full min-w-0 max-w-full flex-col gap-3">
      <SpacesFileHeader
        preview={preview}
        fileName={fileName}
        relPath={relPath}
        mimeType={mimeType}
        isGitBlob={isGitBlob}
        isMd={isMd}
        isDirty={isDirty}
        saving={saving}
        viewTab={viewTab}
        onChangeViewTab={setViewTab}
        pluginPreviewTabs={pluginPreviewTabs}
        mdMode={mdMode}
        onChangeMdMode={setMdMode}
        iconStatus={iconStatus}
        refineryEnabled={refineryEnabled}
        ragChunksEnabled={ragChunksEnabled}
        collabEnabled={collabEnabled}
        reindexing={reindexing}
        canNativeOpen={canNativeOpen}
        nativeOpening={nativeOpening}
        downloadUrl={downloadUrl}
        fdbUri={fdbUri}
        onSaveTextFile={onSaveTextFile}
        onNativeOpen={handleNativeOpen}
        onReindexWithTier={handleReindexWithTier}
        onLoadSheetPage={onLoadSheetPage}
        onOpenCollab={onOpenCollab}
        onOpenRenameMove={onOpenRenameMove}
        onOpenVersions={onOpenVersions}
        onAskAiAboutFile={onAskAiAboutFile}
        onWashFile={onWashFile}
        onRevealPath={onRevealPath}
        onOpenGitRepo={onOpenGitRepo}
      />

      <SpacesRefinedDiagnostics
        showDiagnosticBar={showDiagnosticBar}
        effectiveRefineryStatus={effectiveRefineryStatus}
        refinedData={refinedData}
        ragChunksEnabled={ragChunksEnabled}
        reindexing={reindexing}
        viewTab={viewTab}
        toneLocale={toneLocale}
        onChangeViewTab={setViewTab}
        onReindexWithTier={handleReindexWithTier}
      />

      {activeConflict && onAcceptServerConflict && onOverwriteLocalConflict && (
        <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
          <LazyWikiConflictMerge
            fileName={fileName}
            localContent={activeConflict.localContent}
            serverContent={activeConflict.serverContent}
            saving={saving}
            onAcceptServer={onAcceptServerConflict}
            onOverwriteLocal={onOverwriteLocalConflict}
            onSaveMerged={onSaveMergedConflict}
            onSaveAsSuggestion={onSaveConflictAsSuggestion}
            onDismiss={onDismissConflict}
          />
        </Suspense>
      )}

      {!isGitBlob && activePluginSlot ? (
        <Suspense fallback={<ToneSkeleton className="min-h-[360px] w-full" rounded="md" />}>
          <LazySpacesPluginPreviewPane
            slot={activePluginSlot}
            spaceSlug={spaceSlug}
            relPath={relPath}
            fileName={fileName}
            mimeType={mimeType}
            sizeBytes={fileSizeBytes}
            sha256={fileSha256}
            fdbUri={fdbUri}
            canWrite={canWrite ?? !isGitBlob}
            downloadUrl={downloadUrl}
            onNavigateUri={onNavigateUri}
            onFallbackToOriginal={() => setViewTab("original")}
          />
        </Suspense>
      ) : !isGitBlob && refineryEnabled && viewTab === "parsed" ? (
        <SpacesRefinedPane
          mode="parsed"
          fileName={fileName}
          relPath={relPath}
          mimeType={mimeType}
          fdbUri={fdbUri}
          iconStatus={iconStatus}
          refinedLoading={refinedLoading}
          refinedData={refinedData}
          refinedError={refinedError}
          reindexing={reindexing}
          toneLocale={toneLocale}
          onReindexWithTier={handleReindexWithTier}
          onAskAiAboutFile={onAskAiAboutFile}
          onNavigateUri={onNavigateUri}
        />
      ) : !isGitBlob && ragChunksEnabled && viewTab === "chunks" ? (
        <SpacesRefinedPane
          mode="chunks"
          fileName={fileName}
          relPath={relPath}
          mimeType={mimeType}
          fdbUri={fdbUri}
          iconStatus={iconStatus}
          refinedLoading={refinedLoading}
          refinedData={refinedData}
          refinedError={refinedError}
          reindexing={reindexing}
          toneLocale={toneLocale}
          onReindexWithTier={handleReindexWithTier}
          onAskAiAboutFile={onAskAiAboutFile}
          onNavigateUri={onNavigateUri}
        />
      ) : preview.kind === "git-blob" ? (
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
        ) : isMd ? (
          <Suspense
            fallback={
              <div className="space-y-3 py-4">
                <ToneSkeleton className="h-8 w-1/3" />
                <ToneSkeleton variant="text" lines={8} />
              </div>
            }
          >
            <LazyWikiEditorShell
              spaceSlug={spaceSlug}
              relPath={relPath}
              value={draftContent}
              onChange={onChangeDraft}
              onSave={onSaveTextFile}
              isDirty={isDirty}
              saving={saving}
              onNavigateUri={onNavigateUri}
            />
          </Suspense>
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
      ) : (
        <SpacesMediaPreview
          preview={preview}
          fileName={fileName}
          relPath={relPath}
          mimeType={mimeType}
          downloadUrl={downloadUrl}
          iconStatus={iconStatus}
          refineryEnabled={refineryEnabled}
          hasParsedMarkdown={Boolean(refinedData?.markdown)}
          canNativeOpen={canNativeOpen}
          nativeOpening={nativeOpening}
          onOpenParsedTab={() => setViewTab("parsed")}
          onNativeOpen={handleNativeOpen}
          onLoadSheetPage={onLoadSheetPage}
        />
      )}
    </div>
  );
}
