import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { toneToast } from "@/components/ui/toaster";
import { apiData } from "@/lib/api-data";
import { type KBReindexRequest, type KBTreeEntry, apiKb } from "@/lib/api-kb";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { ProjectItem, SpaceSummary } from "@/types";
import { buildFileFdbUri } from "./spaces/space-utils";
import {
  type RightPanelMode,
  buildCreateTargetPath,
  extractActivePreviewRelPath,
  normalizeInitialPanel,
  planMoveEntries,
  resolveEffectiveRightPanel,
  resolveMobileDetailTitle,
  resolveRenameTargetPath,
  selectDefaultProjectForMount,
} from "./spaces/spaces-view-helpers";
import { SpacesActionDialogs } from "./spaces/SpacesActionDialogs";
import { SpacesDrawers } from "./spaces/SpacesDrawers";
import { SpacesHeaderActions } from "./spaces/SpacesHeaderActions";
import { SpacesLivingOverlays } from "./spaces/SpacesLivingOverlays";
import { SpacesRightCanvas } from "./spaces/SpacesRightCanvas";
import { SpacesSearchBar } from "./spaces/SpacesSearchBar";
import { SpacesTree } from "./spaces/SpacesTree";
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
    if (!normalizedInitialPanel) return;
    onInitialTabHandled?.();
  }, [normalizedInitialPanel, onInitialTabHandled]);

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

  // Tree & external sources state
  const treeState = useSpacesTreeState({
    spaceSlug: space.slug,
    rightPanel,
    normalizedInitialPanel,
    gitEnabled,
    cloudEnabled,
    tRef,
    onError: setError,
  });

  // Preview & editing state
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

  // Living KB P1 proposals drawer, wash modal & pending count
  const livingP1 = useSpacesLivingP1({
    spaceSlug: space.slug,
    t,
    onAcceptServerConflict: previewState.acceptServerConflict,
    onRefreshAfterChange: () => {
      treeState.refreshTree();
      setStorefrontTick((n) => n + 1);
    },
  });

  // Upload queue & chunked progress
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

  // Versions & Trash drawers
  const drawersState = useSpacesVersionsAndTrash({
    spaceSlug: space.slug,
    activeFilePath,
    hasDirtyTextDraft: previewState.hasDirtyTextDraft,
    tRef,
    onOpenByRelPath: previewState.openByRelPath,
    onRefreshTree: treeState.refreshTree,
    onError: setError,
  });

  // Create folder / doc modal
  const [creatingMode, setCreatingMode] = useState<"folder" | "file" | null>(null);
  const [createTargetDir, setCreateTargetDir] = useState("");
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingItem, setCreatingItem] = useState(false);

  // Delete confirm
  const [pendingDelete, setPendingDelete] = useState<KBTreeEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Rename / Move modal
  const [moveSourcePaths, setMoveSourcePaths] = useState<string[] | null>(null);
  const [moveTargetInput, setMoveTargetInput] = useState("");
  const [moving, setMoving] = useState(false);

  // Mount file to project dialog state
  const [mountFileTarget, setMountFileTarget] = useState<KBTreeEntry | null>(null);
  const [spaceProjects, setSpaceProjects] = useState<ProjectItem[]>([]);
  const [loadingSpaceProjects, setLoadingSpaceProjects] = useState(false);
  const [mountProjectId, setMountProjectId] = useState("");
  const [mountRelation, setMountRelation] = useState("source");
  const [mountPinned, setMountPinned] = useState(false);
  const [mountNote, setMountNote] = useState("");
  const [mountingToProject, setMountingToProject] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);

  function openMountToProjectDialog(entry: KBTreeEntry) {
    if (!projectsEnabled) return;
    setMountFileTarget(entry);
    setMountRelation("source");
    setMountPinned(false);
    setMountNote("");
    setMountError(null);
    setLoadingSpaceProjects(true);
    api
      .listProjects(space.slug)
      .then((list) => {
        const { usable, defaultProjectId } = selectDefaultProjectForMount(list);
        setSpaceProjects(usable);
        setMountProjectId(defaultProjectId);
      })
      .catch((err: unknown) => {
        setMountError(formatHumanError(err, tRef.current, "projects.loadFailed").message);
        setSpaceProjects([]);
        setMountProjectId("");
      })
      .finally(() => {
        setLoadingSpaceProjects(false);
      });
  }

  async function handleMountFileToProject() {
    if (!mountFileTarget || !mountProjectId || mountingToProject) return;
    setMountingToProject(true);
    setMountError(null);
    try {
      const targetUri = buildFileFdbUri(space.slug, mountFileTarget.rel_path);
      await api.addProjectLink(mountProjectId, {
        target_uri: targetUri,
        relation: mountRelation,
        pinned: mountPinned,
        note: mountNote.trim() || undefined,
      });
      const proj = spaceProjects.find((p) => p.id === mountProjectId);
      setMountFileTarget(null);
      toneToast.success(
        t("projects.ext.mountToProjectSuccess", { name: proj?.name ?? mountProjectId }),
      );
    } catch (err) {
      setMountError(formatHumanError(err, t, "projects.linkRequiredError").message);
    } finally {
      setMountingToProject(false);
    }
  }

  function handleCopyFileUri(relPath: string) {
    const uri = buildFileFdbUri(space.slug, relPath);
    const fallbackCopy = (): boolean => {
      if (typeof document === "undefined") return false;
      const textarea = document.createElement("textarea");
      textarea.value = uri;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      textarea.remove();
      return copied;
    };

    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(uri)
        .then(() => toneToast.success(t("vault.ext.copiedUri")))
        .catch(() => {
          if (fallbackCopy()) toneToast.success(t("vault.ext.copiedUri"));
          else toneToast.error(t("vault.copyFailed"));
        });
      return;
    }

    if (fallbackCopy()) toneToast.success(t("vault.ext.copiedUri"));
    else toneToast.error(t("vault.copyFailed"));
  }

  function handleDownloadFile(entry: KBTreeEntry) {
    const a = document.createElement("a");
    a.href = api.getDownloadUrl(space.slug, entry.rel_path);
    a.download = entry.name;
    a.click();
  }

  async function handleCreateSubmit() {
    if (creatingItem || !creatingMode) return;
    const plan = buildCreateTargetPath(creatingMode, createTargetDir, newName);
    if (!plan) {
      setCreateError(
        creatingMode === "folder" ? t("vault.folderRequired") : t("vault.docRequired"),
      );
      return;
    }
    setCreatingItem(true);
    setCreateError(null);
    setError(null);
    try {
      let createdDocPath: string | null = null;
      if (creatingMode === "folder") {
        await api.createFolder(space.slug, plan.finalPath);
        toneToast.success(t("vault.createdFolderToast", { name: plan.toastName }));
      } else {
        await api.writeFile(space.slug, plan.finalPath, plan.initialContent ?? "");
        createdDocPath = plan.finalPath;
        toneToast.success(t("vault.createdDocToast", { name: plan.toastName }));
      }
      setNewName("");
      setCreateError(null);
      setCreatingMode(null);
      if (plan.baseDir) treeState.handleExpandDir(plan.baseDir);
      treeState.refreshTree();
      if (createdDocPath) {
        await previewState.openByRelPath(createdDocPath, {
          enterEdit: true,
          skipDirtyCheck: true,
        });
      }
    } catch (err) {
      setCreateError(formatHumanError(err, t, "vault.createFailed").message);
    } finally {
      setCreatingItem(false);
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteEntry(space.slug, target.rel_path);
      if (activeFilePath === target.rel_path) {
        previewState.setPreview(null);
      }
      setPendingDelete(null);
      treeState.refreshTree();
      toneToast.success(t("vault.deletedToast", { name: target.name }));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.deleteFailed").message);
    } finally {
      setDeleting(false);
    }
  }

  async function handleRenameEntry(fromPath: string, nextName: string): Promise<boolean> {
    const toPath = resolveRenameTargetPath(fromPath, nextName);
    if (toPath === fromPath) return true;
    setError(null);
    try {
      try {
        await apiKb.moveEntry(space.slug, { from_path: fromPath, to_path: toPath });
      } catch {
        await apiData.moveFile(space.slug, { from_path: fromPath, to_path: toPath });
      }
      toneToast.success(t("vault.ext.movedToast", { path: toPath }));
      treeState.refreshTree();
      if (activeFilePath === fromPath) {
        void previewState.openByRelPath(toPath, { skipDirtyCheck: true });
      }
      return true;
    } catch (err) {
      setError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
      return false;
    }
  }

  async function handleMoveEntries(paths: string[], targetDir: string) {
    const plan = planMoveEntries(paths, targetDir);
    if (plan.validPaths.length === 0) return;
    setError(null);
    try {
      if (plan.validPaths.length === 1) {
        const singleMove = plan.moves[0];
        if (!singleMove) return;
        try {
          await apiKb.moveEntry(space.slug, { from_path: singleMove.from, to_path: singleMove.to });
        } catch {
          await apiData.moveFile(space.slug, {
            from_path: singleMove.from,
            to_path: singleMove.to,
          });
        }
        toneToast.success(t("vault.ext.movedToast", { path: singleMove.to }));
      } else {
        try {
          const res = await apiKb.batchEntries(space.slug, {
            action: "move",
            paths: plan.validPaths,
            target_dir: plan.cleanDir,
          });
          toneToast.success(
            isZh ? `已移动 ${res.succeeded.length} 项` : `Moved ${res.succeeded.length} items`,
          );
        } catch {
          for (const m of plan.moves) {
            await apiData.moveFile(space.slug, { from_path: m.from, to_path: m.to });
          }
          toneToast.success(
            isZh ? `已移动 ${plan.validPaths.length} 项` : `Moved ${plan.validPaths.length} items`,
          );
        }
      }
      if (plan.cleanDir) treeState.handleExpandDir(plan.cleanDir);
      treeState.refreshTree();
    } catch (err) {
      setError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    }
  }

  async function handleMoveDialogSubmit() {
    if (!moveSourcePaths || moveSourcePaths.length === 0 || moving) return;
    const rawTarget = moveTargetInput.trim().replace(/^\/+/, "");
    setMoving(true);
    setError(null);
    try {
      if (moveSourcePaths.length === 1) {
        const fromPath = moveSourcePaths[0];
        if (!rawTarget || rawTarget === fromPath) return;
        try {
          await apiKb.moveEntry(space.slug, { from_path: fromPath, to_path: rawTarget });
        } catch {
          await apiData.moveFile(space.slug, { from_path: fromPath, to_path: rawTarget });
        }
        setMoveSourcePaths(null);
        setMoveTargetInput("");
        toneToast.success(t("vault.ext.movedToast", { path: rawTarget }));
        treeState.refreshTree();
        if (activeFilePath === fromPath) {
          await previewState.openByRelPath(rawTarget, { skipDirtyCheck: true });
        }
      } else {
        await handleMoveEntries(moveSourcePaths, rawTarget);
        setMoveSourcePaths(null);
        setMoveTargetInput("");
      }
    } catch (err) {
      setError(formatHumanError(err, t, "vault.saveFailed").message);
    } finally {
      setMoving(false);
    }
  }

  async function handleTogglePin(entry: KBTreeEntry) {
    const nextPinned = !entry.pinned;
    try {
      await apiKb.pinEntry(space.slug, {
        path: entry.rel_path,
        kind: entry.is_dir || entry.kind === "folder" ? "folder" : "file",
        pinned: nextPinned,
      });
      toneToast.success(
        nextPinned
          ? isZh
            ? `已置顶 ${entry.name}`
            : `Pinned ${entry.name}`
          : isZh
            ? `已取消置顶 ${entry.name}`
            : `Unpinned ${entry.name}`,
      );
      treeState.refreshTree();
    } catch (err) {
      toneToast.error(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    }
  }

  async function handleBatchReindex(paths: string[]) {
    if (!refineryEnabled || paths.length === 0) return;
    try {
      try {
        const res = await apiKb.batchEntries(space.slug, { action: "reindex", paths });
        toneToast.success(
          isZh
            ? `已提交 ${res.succeeded.length} 项重新解析`
            : `Queued reindex for ${res.succeeded.length} items`,
        );
      } catch {
        for (const p of paths) {
          await apiData.reindexFile(space.slug, p);
        }
        toneToast.success(t("vault.ext.reindexedToast"));
      }
      treeState.refreshTree();
    } catch (err) {
      setError(formatHumanError(err, tRef.current, "vault.searchFailed").message);
    }
  }

  async function handleBatchTrash(paths: string[]) {
    if (paths.length === 0) return;
    try {
      try {
        const res = await apiKb.batchEntries(space.slug, { action: "trash", paths });
        toneToast.success(
          isZh
            ? `已移入回收站 ${res.succeeded.length} 项`
            : `Moved ${res.succeeded.length} items to Trash`,
        );
      } catch {
        for (const p of paths) {
          await api.deleteEntry(space.slug, p);
        }
        toneToast.success(
          isZh ? `已移入回收站 ${paths.length} 项` : `Moved ${paths.length} items to Trash`,
        );
      }
      if (activeFilePath && paths.includes(activeFilePath)) {
        previewState.setPreview(null);
      }
      treeState.refreshTree();
    } catch (err) {
      setError(formatHumanError(err, tRef.current, "vault.deleteFailed").message);
    }
  }

  async function handleReindexFile(relPath: string, tier?: KBReindexRequest["tier"]) {
    if (!refineryEnabled) return;
    try {
      if (tier) {
        treeState.refreshTree();
        return;
      }
      await apiData.reindexFile(space.slug, relPath);
      toneToast.success(t("vault.ext.reindexedToast"));
      treeState.refreshTree();
    } catch (err) {
      setError(formatHumanError(err, t, "vault.searchFailed").message);
    }
  }

  function handleSelectFolder(folderPath: string) {
    const clean = folderPath.replace(/^\/+|\/+$/g, "");
    const openFolder = () => {
      previewState.setPreview(null);
      setActiveFolderPath(clean);
      setRightPanel("preview");
      setMobilePane("detail");
      if (clean) treeState.handleExpandDir(clean);
    };
    if (previewState.hasDirtyTextDraft) {
      previewState.setPendingNavAction(() => openFolder);
      return;
    }
    openFolder();
  }

  async function handleCreateStorefront(folderPath: string, defaultTitle: string) {
    const clean = folderPath.replace(/^\/+|\/+$/g, "");
    const targetPath = clean ? `${clean}/README.md` : "README.md";
    try {
      await api.writeFile(space.slug, targetPath, `# ${defaultTitle}\n\n`);
      treeState.refreshTree();
      setStorefrontTick((n) => n + 1);
      await previewState.openByRelPath(targetPath, { enterEdit: true, skipDirtyCheck: true });
    } catch (err) {
      setError(formatHumanError(err, t, "vault.createFailed").message);
    }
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
      onTogglePin={(entry) => void handleTogglePin(entry)}
      onRenameEntry={handleRenameEntry}
      onMoveEntries={handleMoveEntries}
      onOpenMoveDialog={(paths) => {
        setMoveSourcePaths(paths);
        setMoveTargetInput(paths.length === 1 ? paths[0] : "");
      }}
      onBatchReindex={handleBatchReindex}
      onBatchTrash={handleBatchTrash}
      onDeleteSingle={(entry) => setPendingDelete(entry)}
      onDownloadFile={handleDownloadFile}
      onCopyUri={handleCopyFileUri}
      onMountToProject={openMountToProjectDialog}
      onCreateInDir={(mode, targetDir) => {
        setCreateTargetDir(targetDir);
        setCreatingMode(mode);
        setNewName("");
        setCreateError(null);
      }}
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
      onOpenRenameMove={(relPath) => {
        setMoveSourcePaths([relPath]);
        setMoveTargetInput(relPath);
      }}
      onOpenVersions={(relPath) => void drawersState.openVersionsDrawer(relPath)}
      onReindexFile={(relPath, tier) => void handleReindexFile(relPath, tier)}
      onAskAiAboutFile={handleAskAiAboutFile}
      onRevealPath={(dirPath) => void treeState.revealPath(dirPath)}
      onSelectFolder={handleSelectFolder}
      onUploadToFolder={(targetDir) => {
        uploadState.setUploadTargetDir(targetDir);
        uploadState.setUploadDialogOpen(true);
      }}
      onCreateHandbookInFolder={(targetDir) => {
        setCreateTargetDir(targetDir);
        setCreatingMode("file");
        setNewName("");
        setCreateError(null);
      }}
      onCreateStorefront={handleCreateStorefront}
      onFolderMetaUpdated={() => {
        treeState.refreshTree();
        setStorefrontTick((n) => n + 1);
      }}
      onWashFile={livingP1.setWashTargetPath}
      onOpenProposals={() => livingP1.setProposalsDrawerOpen(true)}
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
            onNewFolder={() => {
              setCreateTargetDir(activeFolderPath);
              setCreatingMode("folder");
              setNewName("");
              setCreateError(null);
            }}
            onNewDoc={() => {
              setCreateTargetDir(activeFolderPath);
              setCreatingMode("file");
              setNewName("");
              setCreateError(null);
            }}
            onAskAssistant={() => onStartAgentInSpace(space.slug)}
            onOpenProposals={() => livingP1.setProposalsDrawerOpen(true)}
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
          <span className="font-sans tone-tabular shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {uploadState.uploadProgress.percent}%
          </span>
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
              ? toneLocale === "zh"
                ? "文件上传失败"
                : "Upload failed"
              : toneLocale === "zh"
                ? "知识库操作失败"
                : "Space action failed"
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
        <ToneCard radius="lg" className="min-h-[420px] min-w-0 max-w-full overflow-hidden">
          {treePane}
        </ToneCard>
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
              <span>{isZh ? "返回目录" : "Back to Files"}</span>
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
        onCloseUploadDialog={() => uploadState.setUploadDialogOpen(false)}
        onSelectUploadFiles={(files) =>
          void uploadState.handleFileSelect(files, undefined, uploadState.uploadTargetDir)
        }
        onRemoveUploadFile={uploadState.removeUploadItem}
        onRetryUploadFile={uploadState.handleRetryUploadItem}
        onWashUploadedFile={livingP1.setWashTargetPath}
        mountFileTarget={mountFileTarget}
        spaceProjects={spaceProjects}
        loadingSpaceProjects={loadingSpaceProjects}
        mountProjectId={mountProjectId}
        mountRelation={mountRelation}
        mountPinned={mountPinned}
        mountNote={mountNote}
        mountingToProject={mountingToProject}
        mountError={mountError}
        onCloseMountDialog={() => setMountFileTarget(null)}
        onDismissMountError={() => setMountError(null)}
        onChangeMountProjectId={setMountProjectId}
        onChangeMountRelation={setMountRelation}
        onChangeMountNote={setMountNote}
        onChangeMountPinned={setMountPinned}
        onSubmitMountToProject={() => void handleMountFileToProject()}
        moveSourcePaths={moveSourcePaths}
        moveTargetInput={moveTargetInput}
        moving={moving}
        onCloseMoveDialog={() => setMoveSourcePaths(null)}
        onChangeMoveTarget={setMoveTargetInput}
        onSubmitMoveDialog={() => void handleMoveDialogSubmit()}
        creatingMode={creatingMode}
        createTargetDir={createTargetDir}
        newName={newName}
        createError={createError}
        creatingItem={creatingItem}
        onCloseCreateDialog={() => {
          setCreatingMode(null);
          setCreateError(null);
        }}
        onChangeNewName={(val) => {
          setNewName(val);
          if (createError) setCreateError(null);
        }}
        onSubmitCreate={() => void handleCreateSubmit()}
        pendingDelete={pendingDelete}
        deleting={deleting}
        onCloseDeleteDialog={() => setPendingDelete(null)}
        onConfirmDelete={() => void handleConfirmDelete()}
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
        onCloseProposals={() => livingP1.setProposalsDrawerOpen(false)}
        washTargetPath={livingP1.washTargetPath}
        onCloseWash={() => livingP1.setWashTargetPath(null)}
        onOpenDocument={(relPath) => {
          setRightPanel("preview");
          setMobilePane("detail");
          void previewState.openByRelPath(relPath);
        }}
        onOpenProposals={() => livingP1.setProposalsDrawerOpen(true)}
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
