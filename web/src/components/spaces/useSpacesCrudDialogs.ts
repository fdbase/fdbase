import { type RefObject, useState } from "react";

import { api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData } from "@/lib/api-data";
import { type KBReindexRequest, type KBTreeEntry, apiKb } from "@/lib/api-kb";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ProjectItem } from "@/types";
import { buildFileFdbUri } from "./space-utils";
import {
  buildCreateTargetPath,
  planMoveEntries,
  resolveRenameTargetPath,
  selectDefaultProjectForMount,
} from "./spaces-view-helpers";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface UseSpacesCrudDialogsOptions {
  spaceSlug: string;
  activeFilePath: string | null;
  projectsEnabled: boolean;
  refineryEnabled: boolean;
  t: TranslateFn;
  tRef: RefObject<TranslateFn>;
  onClearPreview: () => void;
  onOpenByRelPath: (
    rawRelPath: string,
    opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean; page?: number; sheet?: string },
  ) => Promise<void>;
  onExpandDir: (relPath: string) => void;
  onRefreshTree: () => void;
  onBumpStorefront: () => void;
  onError: (msg: string | null) => void;
}

export function useSpacesCrudDialogs({
  spaceSlug,
  activeFilePath,
  projectsEnabled,
  refineryEnabled,
  t,
  tRef,
  onClearPreview,
  onOpenByRelPath,
  onExpandDir,
  onRefreshTree,
  onBumpStorefront,
  onError,
}: UseSpacesCrudDialogsOptions) {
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

  function openCreateDialog(mode: "folder" | "file", targetDir: string, defaultName = "") {
    setCreateTargetDir(targetDir);
    setCreatingMode(mode);
    setNewName(defaultName);
    setCreateError(null);
  }

  function openMoveDialog(paths: string[]) {
    setMoveSourcePaths(paths);
    setMoveTargetInput(paths.length === 1 ? paths[0] : "");
  }

  function openMountToProjectDialog(entry: KBTreeEntry) {
    if (!projectsEnabled) return;
    setMountFileTarget(entry);
    setMountRelation("source");
    setMountPinned(false);
    setMountNote("");
    setMountError(null);
    setLoadingSpaceProjects(true);
    api
      .listProjects(spaceSlug)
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
      const targetUri = buildFileFdbUri(spaceSlug, mountFileTarget.rel_path);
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
    const uri = buildFileFdbUri(spaceSlug, relPath);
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
    a.href = api.getDownloadUrl(spaceSlug, entry.rel_path);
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
    onError(null);
    try {
      let createdDocPath: string | null = null;
      if (creatingMode === "folder") {
        await api.createFolder(spaceSlug, plan.finalPath);
        toneToast.success(t("vault.createdFolderToast", { name: plan.toastName }));
      } else {
        await api.writeFile(spaceSlug, plan.finalPath, plan.initialContent ?? "");
        createdDocPath = plan.finalPath;
        toneToast.success(t("vault.createdDocToast", { name: plan.toastName }));
      }
      setNewName("");
      setCreateError(null);
      setCreatingMode(null);
      if (plan.baseDir) onExpandDir(plan.baseDir);
      onRefreshTree();
      onBumpStorefront();
      if (createdDocPath) {
        await onOpenByRelPath(createdDocPath, {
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
    onError(null);
    try {
      await api.deleteEntry(spaceSlug, target.rel_path);
      if (activeFilePath === target.rel_path) {
        onClearPreview();
      }
      setPendingDelete(null);
      onRefreshTree();
      onBumpStorefront();
      toneToast.success(t("vault.deletedToast", { name: target.name }));
    } catch (err) {
      onError(formatHumanError(err, t, "vault.deleteFailed").message);
    } finally {
      setDeleting(false);
    }
  }

  async function handleRenameEntry(fromPath: string, nextName: string): Promise<boolean> {
    const toPath = resolveRenameTargetPath(fromPath, nextName);
    if (toPath === fromPath) return true;
    onError(null);
    try {
      try {
        await apiKb.moveEntry(spaceSlug, { from_path: fromPath, to_path: toPath });
      } catch {
        await apiData.moveFile(spaceSlug, { from_path: fromPath, to_path: toPath });
      }
      toneToast.success(t("vault.ext.movedToast", { path: toPath }));
      onRefreshTree();
      onBumpStorefront();
      if (activeFilePath === fromPath) {
        void onOpenByRelPath(toPath, { skipDirtyCheck: true });
      }
      return true;
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
      return false;
    }
  }

  async function handleMoveEntries(paths: string[], targetDir: string) {
    const plan = planMoveEntries(paths, targetDir);
    if (plan.validPaths.length === 0) return;
    onError(null);
    try {
      if (plan.validPaths.length === 1) {
        const singleMove = plan.moves[0];
        if (!singleMove) return;
        try {
          await apiKb.moveEntry(spaceSlug, { from_path: singleMove.from, to_path: singleMove.to });
        } catch {
          await apiData.moveFile(spaceSlug, {
            from_path: singleMove.from,
            to_path: singleMove.to,
          });
        }
        toneToast.success(t("vault.ext.movedToast", { path: singleMove.to }));
      } else {
        try {
          const res = await apiKb.batchEntries(spaceSlug, {
            action: "move",
            paths: plan.validPaths,
            target_dir: plan.cleanDir,
          });
          toneToast.success(t("kbLiving.crud.movedItems", { count: res.succeeded.length }));
        } catch {
          for (const m of plan.moves) {
            await apiData.moveFile(spaceSlug, { from_path: m.from, to_path: m.to });
          }
          toneToast.success(t("kbLiving.crud.movedItems", { count: plan.validPaths.length }));
        }
      }
      if (plan.cleanDir) onExpandDir(plan.cleanDir);
      onRefreshTree();
      onBumpStorefront();
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    }
  }

  async function handleMoveDialogSubmit() {
    if (!moveSourcePaths || moveSourcePaths.length === 0 || moving) return;
    const rawTarget = moveTargetInput.trim().replace(/^\/+/, "");
    setMoving(true);
    onError(null);
    try {
      if (moveSourcePaths.length === 1) {
        const fromPath = moveSourcePaths[0];
        if (!rawTarget || rawTarget === fromPath) return;
        try {
          await apiKb.moveEntry(spaceSlug, { from_path: fromPath, to_path: rawTarget });
        } catch {
          await apiData.moveFile(spaceSlug, { from_path: fromPath, to_path: rawTarget });
        }
        setMoveSourcePaths(null);
        setMoveTargetInput("");
        toneToast.success(t("vault.ext.movedToast", { path: rawTarget }));
        onRefreshTree();
        onBumpStorefront();
        if (activeFilePath === fromPath) {
          await onOpenByRelPath(rawTarget, { skipDirtyCheck: true });
        }
      } else {
        await handleMoveEntries(moveSourcePaths, rawTarget);
        setMoveSourcePaths(null);
        setMoveTargetInput("");
      }
    } catch (err) {
      onError(formatHumanError(err, t, "vault.saveFailed").message);
    } finally {
      setMoving(false);
    }
  }

  async function handleTogglePin(entry: KBTreeEntry) {
    const nextPinned = !entry.pinned;
    try {
      await apiKb.pinEntry(spaceSlug, {
        path: entry.rel_path,
        kind: entry.is_dir || entry.kind === "folder" ? "folder" : "file",
        pinned: nextPinned,
      });
      toneToast.success(
        nextPinned
          ? t("kbLiving.crud.pinnedItem", { name: entry.name })
          : t("kbLiving.crud.unpinnedItem", { name: entry.name }),
      );
      onRefreshTree();
    } catch (err) {
      toneToast.error(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    }
  }

  async function handleBatchReindex(paths: string[]) {
    if (!refineryEnabled || paths.length === 0) return;
    try {
      try {
        const res = await apiKb.batchEntries(spaceSlug, { action: "reindex", paths });
        toneToast.success(t("kbLiving.crud.queuedReindex", { count: res.succeeded.length }));
      } catch {
        for (const p of paths) {
          await apiData.reindexFile(spaceSlug, p);
        }
        toneToast.success(t("vault.ext.reindexedToast"));
      }
      onRefreshTree();
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.searchFailed").message);
    }
  }

  async function handleBatchTrash(paths: string[]) {
    if (paths.length === 0) return;
    try {
      try {
        const res = await apiKb.batchEntries(spaceSlug, { action: "trash", paths });
        toneToast.success(t("kbLiving.crud.movedToTrash", { count: res.succeeded.length }));
      } catch {
        for (const p of paths) {
          await api.deleteEntry(spaceSlug, p);
        }
        toneToast.success(t("kbLiving.crud.movedToTrash", { count: paths.length }));
      }
      if (activeFilePath && paths.includes(activeFilePath)) {
        onClearPreview();
      }
      onRefreshTree();
      onBumpStorefront();
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.deleteFailed").message);
    }
  }

  async function handleReindexFile(relPath: string, tier?: KBReindexRequest["tier"]) {
    if (!refineryEnabled) return;
    try {
      if (tier) {
        onRefreshTree();
        return;
      }
      await apiData.reindexFile(spaceSlug, relPath);
      toneToast.success(t("vault.ext.reindexedToast"));
      onRefreshTree();
    } catch (err) {
      onError(formatHumanError(err, t, "vault.searchFailed").message);
    }
  }

  async function handleCreateStorefront(folderPath: string, defaultTitle: string) {
    const clean = folderPath.replace(/^\/+|\/+$/g, "");
    const targetPath = clean ? `${clean}/README.md` : "README.md";
    try {
      await api.writeFile(spaceSlug, targetPath, `# ${defaultTitle}\n\n`);
      onRefreshTree();
      onBumpStorefront();
      await onOpenByRelPath(targetPath, { enterEdit: true, skipDirtyCheck: true });
    } catch (err) {
      onError(formatHumanError(err, t, "vault.createFailed").message);
    }
  }

  return {
    creatingMode,
    setCreatingMode,
    createTargetDir,
    newName,
    setNewName,
    createError,
    setCreateError,
    creatingItem,
    openCreateDialog,
    handleCreateSubmit,
    pendingDelete,
    setPendingDelete,
    deleting,
    handleConfirmDelete,
    moveSourcePaths,
    setMoveSourcePaths,
    moveTargetInput,
    setMoveTargetInput,
    moving,
    openMoveDialog,
    handleRenameEntry,
    handleMoveEntries,
    handleMoveDialogSubmit,
    mountFileTarget,
    setMountFileTarget,
    spaceProjects,
    loadingSpaceProjects,
    mountProjectId,
    setMountProjectId,
    mountRelation,
    setMountRelation,
    mountPinned,
    setMountPinned,
    mountNote,
    setMountNote,
    mountingToProject,
    mountError,
    setMountError,
    openMountToProjectDialog,
    handleMountFileToProject,
    handleCopyFileUri,
    handleDownloadFile,
    handleTogglePin,
    handleBatchReindex,
    handleBatchTrash,
    handleReindexFile,
    handleCreateStorefront,
  };
}
