import { ArrowLeft, Home, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { SpaceSummary } from "@/types";
import { buildFileFdbUri } from "./spaces/space-utils";
import {
  type RightPanelMode,
  extractActivePreviewRelPath,
  isProposalsInitialTab,
  normalizeInitialPanel,
  resolveEffectiveRightPanel,
  resolveMobileDetailTitle,
} from "./spaces/spaces-view-helpers";
import { SpacesActionDialogs } from "./spaces/SpacesActionDialogs";
import { SpacesDrawers } from "./spaces/SpacesDrawers";
import { SpacesHeaderActions } from "./spaces/SpacesHeaderActions";
import { SpacesLivingOverlays } from "./spaces/SpacesLivingOverlays";
import { SpacesRightCanvas } from "./spaces/SpacesRightCanvas";
import { SpacesSearchBar } from "./spaces/SpacesSearchBar";
import { SpacesTree } from "./spaces/SpacesTree";
import { useSpacesCrudDialogs } from "./spaces/useSpacesCrudDialogs";
import { useSpacesFilePreview } from "./spaces/useSpacesFilePreview";
import { useSpacesLivingP1 } from "./spaces/useSpacesLivingP1";
import { useSpacesTreeState } from "./spaces/useSpacesTreeState";
import { useSpacesUpload } from "./spaces/useSpacesUpload";
import { useSpacesVersionsAndTrash } from "./spaces/useSpacesVersionsAndTrash";

interface SpacesViewProps {
  space: SpaceSummary;
  currentUserId?: string;
  initialFilePath?: string | null;
  initialTab?: string | null;
  initialProposalId?: string | null;
  initialStatusFilter?: string | null;
  onInitialFileHandled?: () => void;
  onInitialTabHandled?: () => void;
  onStartAgentInSpace: (spaceSlug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesView({
  space,
  currentUserId,
  initialFilePath,
  initialTab,
  initialProposalId,
  initialStatusFilter,
  onInitialFileHandled,
  onInitialTabHandled,
  onStartAgentInSpace,
  onNavigateUri,
}: SpacesViewProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const shellCaps = useShellCapabilities();
  const { refineryEnabled } = shellCaps;
  const gitEnabled = shellCaps.isExtensionEnabled("mod-git-kb", [
    "ext-git-kb",
    "ext-git",
    "git-kb",
    "gitkb",
  ]);
  const cloudEnabled = shellCaps.isExtensionEnabled("mod-cloud-assets", [
    "ext-cloud-assets",
    "cloud-assets",
    "cloudassets",
  ]);
  const connectorsEnabled = shellCaps.isExtensionEnabled("kb-connectors", [
    "ext-kb-connectors",
    "kbconnectors",
  ]);
  const projectsEnabled = shellCaps.isExtensionEnabled("mod-projects", [
    "ext-projects",
    "projects",
  ]);

  const normalizedInitialPanel = normalizeInitialPanel(initialTab);
  const openProposalsOnInit = isProposalsInitialTab(initialTab) || Boolean(initialProposalId);
  const [rightPanel, setRightPanel] = useState<RightPanelMode>(normalizedInitialPanel ?? "preview");
  const [prevInitialPanel, setPrevInitialPanel] = useState<RightPanelMode | null>(
    normalizedInitialPanel,
  );
  if (normalizedInitialPanel !== prevInitialPanel) {
    setPrevInitialPanel(normalizedInitialPanel);
    if (normalizedInitialPanel) {
      setRightPanel(normalizedInitialPanel);
    }
  }

  useEffect(() => {
    if (!normalizedInitialPanel && !openProposalsOnInit) return;
    onInitialTabHandled?.();
  }, [normalizedInitialPanel, onInitialTabHandled, openProposalsOnInit]);

  const [error, setError] = useState<string | null>(null);
  const [activeFolderPath, setActiveFolderPath] = useState("");
  const [healthDrawerOpen, setHealthDrawerOpen] = useState(false);
  const [storefrontTick, setStorefrontTick] = useState(0);
  const [prevSpaceSlug, setPrevSpaceSlug] = useState(space.slug);
  if (prevSpaceSlug !== space.slug) {
    setPrevSpaceSlug(space.slug);
    setActiveFolderPath("");
    setHealthDrawerOpen(false);
  }
  const [isDesktopMd, setIsDesktopMd] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  const [mobilePane, setMobilePane] = useState<"tree" | "detail">(() =>
    initialFilePath || normalizedInitialPanel ? "detail" : "tree",
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopMd(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const treeState = useSpacesTreeState({
    spaceSlug: space.slug,
    rightPanel,
    normalizedInitialPanel,
    gitEnabled,
    cloudEnabled,
    tRef,
    onError: setError,
  });

  const previewState = useSpacesFilePreview({
    spaceSlug: space.slug,
    rightPanel,
    normalizedInitialPanel,
    initialFilePath,
    onInitialFileHandled,
    refineryEnabled,
    childrenByParent: treeState.childrenByParent,
    tRef,
    onSetRightPanel: setRightPanel,
    onSetMobilePane: setMobilePane,
    onToggleDir: treeState.handleToggleDir,
    onRevealPath: treeState.revealPath,
    onRefreshTree: treeState.refreshTree,
    onError: setError,
  });

  const livingP1 = useSpacesLivingP1({
    spaceSlug: space.slug,
    t,
    onAcceptServerConflict: previewState.acceptServerConflict,
    onRefreshAfterChange: () => {
      treeState.refreshTree();
      setStorefrontTick((n) => n + 1);
    },
  });

  // Sync deep-link to proposals drawer (`?tab=proposals&proposal=<id>&status=<status>`)
  const proposalDeepLinkSeed = openProposalsOnInit
    ? `${space.slug}:${initialProposalId ?? ""}:${initialStatusFilter ?? ""}`
    : "";
  const [prevProposalDeepLinkSeed, setPrevProposalDeepLinkSeed] = useState("");
  if (proposalDeepLinkSeed && proposalDeepLinkSeed !== prevProposalDeepLinkSeed) {
    setPrevProposalDeepLinkSeed(proposalDeepLinkSeed);
    livingP1.openProposalsDrawer({
      statusFilter: initialStatusFilter ?? "pending",
      proposalId: initialProposalId ?? null,
    });
  }

  const uploadState = useSpacesUpload({
    spaceSlug: space.slug,
    t,
    onExpandDir: treeState.handleExpandDir,
    onRefreshTree: treeState.refreshTree,
    onError: setError,
    onWashFile: livingP1.setWashTargetPath,
  });

  const activeFilePath = extractActivePreviewRelPath(previewState.preview);
  const activeGitKey =
    previewState.preview?.kind === "git-blob"
      ? `${previewState.preview.repo.id}:${previewState.preview.blob.path}`
      : null;

  const drawersState = useSpacesVersionsAndTrash({
    spaceSlug: space.slug,
    activeFilePath,
    hasDirtyTextDraft: previewState.hasDirtyTextDraft,
    tRef,
    onOpenByRelPath: previewState.openByRelPath,
    onRefreshTree: treeState.refreshTree,
    onError: setError,
  });

  const crud = useSpacesCrudDialogs({
    spaceSlug: space.slug,
    activeFilePath,
    projectsEnabled,
    refineryEnabled,
    t,
    tRef,
    onClearPreview: previewState.clearPreview,
    onOpenByRelPath: previewState.openByRelPath,
    onExpandDir: treeState.handleExpandDir,
    onRefreshTree: treeState.refreshTree,
    onBumpStorefront: () => setStorefrontTick((n) => n + 1),
    onError: setError,
  });

  function handleSelectFolder(folderPath: string, opts?: { expand?: boolean }) {
    const clean = folderPath.replace(/^\/+|\/+$/g, "");
    const openFolder = () => {
      previewState.clearPreview();
      setActiveFolderPath(clean);
      setRightPanel("preview");
      setMobilePane("detail");
      if (clean && opts?.expand !== false) treeState.handleExpandDir(clean);
    };
    if (previewState.hasDirtyTextDraft) {
      previewState.setPendingNavAction(() => openFolder);
      return;
    }
    openFolder();
  }

  function handleAskAiAboutFile(relPath: string) {
    if (!shellCaps.isNavEnabled("hub")) return;
    if (onNavigateUri) {
      const uri = buildFileFdbUri(space.slug, relPath);
      const prompt = t("vault.ext.askAiFilePrompt", { uri });
      onNavigateUri(
        `fdb://${encodeURIComponent(space.slug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
      );
      return;
    }
    onStartAgentInSpace(space.slug);
  }

  const effectiveRightPanel = resolveEffectiveRightPanel(rightPanel, {
    gitEnabled,
    cloudEnabled,
    connectorsEnabled,
  });
  const mobileDetailTitle = resolveMobileDetailTitle({
    rightPanel,
    activeFilePath,
    activeFolderPath,
    activeGitKey,
    isZh,
  });

  const treePane = (
    <SpacesTree
      spaceSlug={space.slug}
      childrenByParent={treeState.childrenByParent}
      loadingDirs={treeState.loadingDirs}
      expandedPaths={treeState.expandedPaths}
      pinnedEntries={treeState.pinnedEntries}
      quota={treeState.quota}
      sortBy={treeState.sortBy}
      compactFolders={treeState.compactFolders}
      activeFilePath={activeFilePath}
      activeFolderPath={activeFolderPath}
      activeGitKey={activeGitKey}
      activePanel={rightPanel}
      gitRepos={treeState.gitRepos}
      gitTreeByKey={treeState.gitTreeByKey}
      loadingGitKeys={treeState.loadingGitKeys}
      cloudStores={treeState.cloudStores}
      isInitialLoading={treeState.isInitialLoading}
      onToggleDir={treeState.handleToggleDir}
      onExpandDir={treeState.handleExpandDir}
      onSelectFolder={handleSelectFolder}
      onOpenFile={previewState.openEntry}
      onOpenPinned={(entry) => {
        if (entry.is_dir || entry.kind === "folder") {
          handleSelectFolder(entry.rel_path);
          void treeState.revealPath(entry.rel_path);
        } else {
          previewState.openEntry(entry);
        }
      }}
      onTogglePin={(entry) => void crud.handleTogglePin(entry)}
      onRenameEntry={crud.handleRenameEntry}
      onMoveEntries={crud.handleMoveEntries}
      onOpenMoveDialog={crud.openMoveDialog}
      onBatchReindex={crud.handleBatchReindex}
      onBatchTrash={crud.handleBatchTrash}
      onDeleteSingle={(entry) => crud.setPendingDelete(entry)}
      onDownloadFile={crud.handleDownloadFile}
      onCopyUri={crud.handleCopyFileUri}
      onMountToProject={crud.openMountToProjectDialog}
      onCreateInDir={(mode, targetDir) => crud.openCreateDialog(mode, targetDir)}
      onOpenUploadDialog={(targetDir) => {
        uploadState.setUploadTargetDir(targetDir);
        uploadState.setUploadDialogOpen(true);
      }}
      onUploadFilesToDir={(files, targetDir) => {
        void uploadState.handleFileSelect(files, undefined, targetDir);
      }}
      onChangeSortBy={treeState.setSortBy}
      onToggleCompactFolders={() => treeState.setCompactFolders((prev) => !prev)}
      onRefresh={treeState.refreshTree}
      onOpenTrash={() => void drawersState.openTrashDrawer()}
      onOpenCloudPanel={() => {
        treeState.setCloudSourcesRequested(true);
        setRightPanel("cloud");
        setMobilePane("detail");
      }}
      onOpenGitPanel={() => {
        treeState.setGitSourcesRequested(true);
        setRightPanel("git");
        setMobilePane("detail");
      }}
      onOpenConnectorsPanel={() => {
        setRightPanel("connectors");
        setMobilePane("detail");
      }}
      onExpandCloudSection={() => treeState.setCloudSourcesRequested(true)}
      onExpandGitSection={() => treeState.setGitSourcesRequested(true)}
      onToggleGitFolder={(repo, dirPath) => void treeState.handleToggleGitFolder(repo, dirPath)}
      onOpenGitBlob={previewState.handleOpenGitBlob}
    />
  );

  const rightCanvasPane = (
    <SpacesRightCanvas
      space={space}
      currentUserId={currentUserId}
      isZh={isZh}
      effectiveRightPanel={effectiveRightPanel}
      activeFolderPath={activeFolderPath}
      storefrontTick={storefrontTick}
      preview={previewState.preview}
      loadingPreview={previewState.loadingPreview}
      draftContent={previewState.draftContent}
      saving={previewState.saving}
      autoEditPath={previewState.autoEditPath}
      conflictState={previewState.conflictState}
      onAcceptServerConflict={previewState.acceptServerConflict}
      onOverwriteLocalConflict={previewState.overwriteWithLocalConflict}
      onSaveMergedConflict={previewState.saveMergedConflict}
      onSaveConflictAsSuggestion={() =>
        livingP1.saveConflictAsSuggestion(previewState.conflictState)
      }
      onDismissConflict={previewState.dismissConflict}
      onSetRightPanel={setRightPanel}
      onSourcesCountChange={treeState.bumpSourcesTick}
      onChangeDraft={previewState.setDraftContent}
      onSaveTextFile={previewState.handleSaveFile}
      onLoadSheetPage={previewState.loadSheetPage}
      onOpenByRelPath={previewState.openByRelPath}
      onOpenRenameMove={(relPath) => crud.openMoveDialog([relPath])}
      onOpenVersions={(relPath) => void drawersState.openVersionsDrawer(relPath)}
      onReindexFile={(relPath, tier) => void crud.handleReindexFile(relPath, tier)}
      onAskAiAboutFile={handleAskAiAboutFile}
      onRevealPath={(dirPath) => void treeState.revealPath(dirPath)}
      onSelectFolder={handleSelectFolder}
      onUploadToFolder={(targetDir) => {
        uploadState.setUploadTargetDir(targetDir);
        uploadState.setUploadDialogOpen(true);
      }}
      onCreateHandbookInFolder={(targetDir) => crud.openCreateDialog("file", targetDir)}
      onCreateStorefront={crud.handleCreateStorefront}
      onFolderMetaUpdated={() => {
        treeState.refreshTree();
        setStorefrontTick((n) => n + 1);
      }}
      onWashFile={livingP1.setWashTargetPath}
      onOpenProposals={livingP1.openProposalsDrawer}
      onProposalsCreated={() => livingP1.refreshProposalCount()}
      onNavigateUri={onNavigateUri}
    />
  );

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <TonePageHeader
        title={space.name || t("nav.vault")}
        bordered={false}
        actions={
          <SpacesHeaderActions
            hasDirtyTextDraft={previewState.hasDirtyTextDraft}
            uploading={Boolean(uploadState.uploadProgress)}
            refreshing={treeState.isInitialLoading}
            hubEnabled={shellCaps.isNavEnabled("hub")}
            pendingProposalsCount={livingP1.pendingProposalsCount}
            onUpload={() => {
              uploadState.setUploadTargetDir(activeFolderPath);
              uploadState.setUploadDialogOpen(true);
            }}
            onNewFolder={() => crud.openCreateDialog("folder", activeFolderPath)}
            onNewDoc={() => crud.openCreateDialog("file", activeFolderPath)}
            onAskAssistant={() => onStartAgentInSpace(space.slug)}
            onOpenProposals={() => livingP1.openProposalsDrawer()}
            onOpenHealth={() => setHealthDrawerOpen(true)}
            onRefresh={() => {
              treeState.refreshTree();
              setStorefrontTick((n) => n + 1);
            }}
          />
        }
      />

      {uploadState.uploadProgress && (
        <ToneCard
          variant="subtle"
          radius="md"
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-3">
            <ToneProgressRing
              value={uploadState.uploadProgress.percent}
              max={100}
              size="sm"
              tone="accent"
              label={uploadState.uploadProgress.fileName}
              locale={toneLocale}
            />
            <span className="font-sans tone-tabular truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              {t("vault.uploadingPart", {
                name: uploadState.uploadProgress.fileName,
                part: uploadState.uploadProgress.part,
                total: uploadState.uploadProgress.totalParts,
                percent: uploadState.uploadProgress.percent,
              })}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              {uploadState.uploadProgress.percent}%
            </span>
            <ToneButton type="button" variant="ghost" size="xs" onClick={uploadState.cancelUpload}>
              <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("kbLiving.cancelUpload")}
            </ToneButton>
          </div>
        </ToneCard>
      )}

      <SpacesSearchBar
        spaceSlug={space.slug}
        onOpenFileRelPath={(relPath) => {
          setRightPanel("preview");
          void previewState.openByRelPath(relPath);
        }}
        onNavigateUri={onNavigateUri}
      />

      {error && (
        <ToneAlert
          tone="destructive"
          title={
            uploadState.lastFailedUpload
              ? t("kbLiving.uploadFailedTitle")
              : t("kbLiving.actionFailedTitle")
          }
          dismissible
          onDismiss={() => {
            uploadState.setLastFailedUpload(null);
            setError(null);
          }}
          action={
            uploadState.lastFailedUpload ? (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={Boolean(uploadState.uploadProgress)}
                onClick={() =>
                  void uploadState.handleFileSelect(
                    uploadState.lastFailedUpload!.files,
                    undefined,
                    uploadState.lastFailedUpload!.targetDir,
                  )
                }
              >
                {t("vault.retryUpload")}
              </ToneButton>
            ) : (
              <ToneButton variant="secondary" size="xs" onClick={treeState.refreshTree}>
                {t("common.refresh")}
              </ToneButton>
            )
          }
        >
          {error}
        </ToneAlert>
      )}

      {isDesktopMd ? (
        <ToneSplitPane
          className="h-[calc(100dvh-11.5rem)] min-h-[460px]"
          defaultRatio={0.32}
          minFirstPx={220}
          minSecondPx={300}
          stackBelow={768}
          storageKey="fdbase-spaces-split"
          collapsible="first"
          firstLabel={t("vault.tab.files")}
          secondLabel={t("vault.ext.previewMode")}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          secondClassName="tone-scrollbar overflow-y-auto p-4 sm:p-5"
          first={treePane}
          second={rightCanvasPane}
        />
      ) : mobilePane === "tree" ? (
        <div className="min-w-0 max-w-full space-y-2">
          <div className="flex items-center justify-between gap-2">
            <ToneButton
              type="button"
              variant="secondary"
              size="sm"
              className="tone-touch-target w-full justify-start gap-2"
              onClick={() => handleSelectFolder("")}
            >
              <Home
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("kbLiving.storefront.rootHome")}</span>
            </ToneButton>
          </div>
          <ToneCard radius="lg" className="min-h-[420px] min-w-0 max-w-full overflow-hidden">
            {treePane}
          </ToneCard>
        </div>
      ) : (
        <div className="min-w-0 max-w-full space-y-3">
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] pb-2">
            <ToneButton
              variant="ghost"
              size="sm"
              className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1.5 px-2"
              onClick={() => setMobilePane("tree")}
            >
              <ArrowLeft
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("kbLiving.backToFiles")}</span>
            </ToneButton>
            <span className="min-w-0 truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
              {mobileDetailTitle}
            </span>
          </div>
          <div className="min-h-[340px] min-w-0 max-w-full">{rightCanvasPane}</div>
        </div>
      )}

      <SpacesActionDialogs
        uploadDialogOpen={uploadState.uploadDialogOpen}
        uploadTargetDir={uploadState.uploadTargetDir}
        uploadQueue={uploadState.uploadQueue}
        uploadProgress={uploadState.uploadProgress}
        lastUploadedWashablePath={uploadState.lastUploadedWashablePath}
        uploadedWashablePaths={uploadState.uploadedWashablePaths}
        onCloseUploadDialog={() => uploadState.setUploadDialogOpen(false)}
        onSelectUploadFiles={(files) =>
          void uploadState.handleFileSelect(files, undefined, uploadState.uploadTargetDir)
        }
        onRemoveUploadFile={uploadState.removeUploadItem}
        onRetryUploadFile={uploadState.handleRetryUploadItem}
        onCancelUpload={uploadState.cancelUpload}
        onClearWashablePath={uploadState.clearWashablePath}
        onWashUploadedFile={livingP1.setWashTargetPath}
        mountFileTarget={crud.mountFileTarget}
        spaceProjects={crud.spaceProjects}
        loadingSpaceProjects={crud.loadingSpaceProjects}
        mountProjectId={crud.mountProjectId}
        mountRelation={crud.mountRelation}
        mountPinned={crud.mountPinned}
        mountNote={crud.mountNote}
        mountingToProject={crud.mountingToProject}
        mountError={crud.mountError}
        onCloseMountDialog={() => crud.setMountFileTarget(null)}
        onDismissMountError={() => crud.setMountError(null)}
        onChangeMountProjectId={crud.setMountProjectId}
        onChangeMountRelation={crud.setMountRelation}
        onChangeMountNote={crud.setMountNote}
        onChangeMountPinned={crud.setMountPinned}
        onSubmitMountToProject={() => void crud.handleMountFileToProject()}
        moveSourcePaths={crud.moveSourcePaths}
        moveTargetInput={crud.moveTargetInput}
        moving={crud.moving}
        onCloseMoveDialog={() => crud.setMoveSourcePaths(null)}
        onChangeMoveTarget={crud.setMoveTargetInput}
        onSubmitMoveDialog={() => void crud.handleMoveDialogSubmit()}
        creatingMode={crud.creatingMode}
        createTargetDir={crud.createTargetDir}
        newName={crud.newName}
        createError={crud.createError}
        creatingItem={crud.creatingItem}
        onCloseCreateDialog={() => {
          crud.setCreatingMode(null);
          crud.setCreateError(null);
        }}
        onChangeNewName={(val) => {
          crud.setNewName(val);
          if (crud.createError) crud.setCreateError(null);
        }}
        onSubmitCreate={() => void crud.handleCreateSubmit()}
        pendingDelete={crud.pendingDelete}
        deleting={crud.deleting}
        onCloseDeleteDialog={() => crud.setPendingDelete(null)}
        onConfirmDelete={() => void crud.handleConfirmDelete()}
        pendingNavAction={previewState.pendingNavAction}
        onClosePendingNav={() => previewState.setPendingNavAction(null)}
        onConfirmPendingNav={() => {
          const action = previewState.pendingNavAction;
          previewState.setPendingNavAction(null);
          action?.();
        }}
      />

      <SpacesDrawers
        versionsPath={drawersState.versionsPath}
        versionsList={drawersState.versionsList}
        loadingVersions={drawersState.loadingVersions}
        versionsError={drawersState.versionsError}
        restoringVersionId={drawersState.restoringVersionId}
        onCloseVersions={() => drawersState.setVersionsPath(null)}
        onRefreshVersions={(relPath) => void drawersState.openVersionsDrawer(relPath)}
        onRestoreVersion={(ver) => void drawersState.handleRestoreVersion(ver)}
        trashOpen={drawersState.trashOpen}
        trashedFiles={drawersState.trashedFiles}
        loadingTrash={drawersState.loadingTrash}
        trashError={drawersState.trashError}
        restoringTrashId={drawersState.restoringTrashId}
        onCloseTrash={() => drawersState.setTrashOpen(false)}
        onRefreshTrash={() => void drawersState.openTrashDrawer()}
        onRestoreTrashedFile={(item) => void drawersState.handleRestoreTrashedFile(item)}
      />

      <SpacesLivingOverlays
        spaceSlug={space.slug}
        healthOpen={healthDrawerOpen}
        onCloseHealth={() => setHealthDrawerOpen(false)}
        proposalsOpen={livingP1.proposalsDrawerOpen}
        proposalsInitialStatusFilter={livingP1.proposalsInitialStatusFilter}
        proposalsInitialId={livingP1.proposalsInitialId}
        onCloseProposals={livingP1.closeProposalsDrawer}
        washTargetPath={livingP1.washTargetPath}
        onCloseWash={() => livingP1.setWashTargetPath(null)}
        onOpenDocument={(relPath, opts) => {
          setRightPanel("preview");
          setMobilePane("detail");
          void previewState.openByRelPath(relPath, opts);
        }}
        onOpenProposals={livingP1.openProposalsDrawer}
        onCreateHandbookForGap={(gap) => {
          setHealthDrawerOpen(false);
          crud.openCreateDialog("file", activeFolderPath, gap.sample_query);
        }}
        onWashCommitted={uploadState.clearWashablePath}
        onPendingProposalsCountChange={livingP1.setPendingProposalsCount}
        onRefreshAfterMutation={() => {
          treeState.refreshTree();
          setStorefrontTick((n) => n + 1);
          livingP1.refreshProposalCount();
        }}
        onNavigateUri={onNavigateUri}
      />
    </div>
  );
}
