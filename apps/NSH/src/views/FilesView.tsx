/**
 * FilesView — Clean dual-face file browser & native preview (Space files + Local trusted folders).
 *
 * Features:
 * - Real native macOS file upload via `FileDialog.openFile()` + `apiClient.uploadKbLocalFile` (`POST /api/v1/kb/upload`)
 * - Aligned Codync `bg-tint-group p-0.5 rounded-lg` segmented pill tracks with sliding `Tabs` indicator
 * - Native Markdown `TextView`, read-only code `Editor`, `Image`, rename, download, reveal-in-Finder, Undo delete
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  type JSX,
  keymap,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, type SelectItem, TextView } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
  toastUndo,
  typographyPrefs,
} from "../lib/store";
import type { KbNode, TrustedFolder, WorkspaceDirEntry } from "../lib/types";
import {
  animateLayout,
  buildToneMarkdownStyles,
  FileTypeIcon,
  G2,
  MOTION,
  TONE_MARKDOWN_CLASSES,
  TONE_MARKDOWN_STATIC_OPTIONS,
  ToneButton,
  ToneCopyButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { buildSafeCodeBlockMarkdown, FilesDialogs, filesCopy } from "./workspace/FilesDialogs";
export { buildSafeCodeBlockMarkdown };
import { StyledSelect } from "./workspace/StyledSelect";
import {
  detectCodeLanguage,
  detectFilePreviewKind,
  formatBytes,
  formatShortDateTime,
} from "./workspace/workspaceData";

type FilesFace = "space" | "local";
type FilesLayout = "list" | "grid";

export interface FilesViewProps {
  /** When embedded inside WorkspaceView, hides standalone top bar and left file sidebar. */
  hideSidebar?: boolean;
  /** Controlled space file ID (reactive when passed from WorkspaceView). */
  fileId?: string | null;
  initialFileId?: string | null;
  onSelectFile?: (fileId: string) => void;
}

const faceSegments = (): readonly ToneSegmentedItem<FilesFace>[] => [
  { value: "space", label: t("files.face.space"), testID: "files-face-space" },
  { value: "local", label: t("files.face.local"), testID: "files-face-local" },
];

const layoutSegments = (): readonly ToneSegmentedItem<FilesLayout>[] => [
  { value: "list", label: t("files.layout.list"), testID: "files-layout-list" },
  { value: "grid", label: t("files.layout.grid"), testID: "files-layout-grid" },
];

interface UnifiedFileItem {
  id: string;
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  mimeType?: string | null;
  updatedAt?: string | null;
  excerpt?: string | null;
  inlineContent?: string;
  imageSrc?: string;
  sourceFace: FilesFace;
}

export function FilesView(props?: FilesViewProps): JSX.Element {
  const activeFace = signal<FilesFace>("space");
  const layoutMode = signal<FilesLayout>("list");
  const searchOpen = signal<boolean>(false);

  const spaceFiles = signal<KbNode[]>([]);
  const trustedFolders = signal<TrustedFolder[]>([]);
  const activeRootPath = signal<string>("");
  const currentRelPath = signal<string>("");
  const localEntries = signal<WorkspaceDirEntry[]>([]);
  const loading = signal<boolean>(true);

  // Per-field controlled signals (#7538)
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");

  // Selected preview state
  const selectedItem = signal<UnifiedFileItem | null>(null);
  const previewText = signal<string>("");
  const previewImageSrc = signal<string>("");
  const previewImageError = signal<string | null>(null);
  const previewTruncated = signal<boolean>(false);
  const previewLoading = signal<boolean>(false);
  const downloading = signal<boolean>(false);

  // Rename Space File dialog
  const renameOpen = signal<boolean>(false);
  const renameValue = signal<string>("");
  const renameError = signal<string | null>(null);

  // Fallback path upload dialog (headless tests or manual path entry)
  const ingestOpen = signal<boolean>(false);
  const ingestPath = signal<string>("");
  const ingestError = signal<string | null>(null);
  const ingesting = signal<boolean>(false);

  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (searchOpen()) {
        animateLayout(180);
        searchOpen.set(false);
        searchRaw.set("");
        searchCommitted.set("");
      }
    },
    { when: "always" },
  );

  cleanup(() => {
    unbindEscape();
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
  });

  const selectSpaceFile = (node: KbNode, notifyParent = true) => {
    const item: UnifiedFileItem = {
      id: node.id,
      name: node.title,
      path: node.slug ?? node.title,
      isDir: false,
      sizeBytes: node.size_bytes ?? (node.content_markdown?.length ?? 0),
      mimeType: node.mime_type,
      updatedAt: node.updated_at,
      excerpt: node.excerpt ?? null,
      inlineContent: node.content_markdown,
      sourceFace: "space",
    };
    selectedItem.set(item);
    if (notifyParent) {
      props?.onSelectFile?.(node.id);
    }
    previewTruncated.set(false);
    previewImageSrc.set("");
    previewImageError.set(null);

    const kind = detectFilePreviewKind(node.title, node.mime_type);
    if (kind === "markdown" || kind === "code") {
      if (node.content_markdown !== undefined) {
        previewText.set(node.content_markdown);
        previewLoading.set(false);
      } else {
        previewLoading.set(true);
        void apiClient
          .getKbNode(node.id)
          .then(async (detail) => {
            spaceFiles.update((list) =>
              list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n)),
            );
            let content = detail.content_markdown;
            if (content === undefined) {
              content = await apiClient.fetchKbFileText(node.id);
            }
            if (selectedItem()?.id === detail.id) {
              previewText.set(content ?? "");
            }
          })
          .catch(() => {
            if (selectedItem()?.id === node.id) previewText.set("");
          })
          .finally(() => {
            if (selectedItem()?.id === node.id) previewLoading.set(false);
          });
      }
    } else if (kind === "image") {
      previewText.set("");
      previewLoading.set(true);
      void apiClient
        .fetchKbFileDataUrl(node.id, node.mime_type ?? undefined)
        .then((dataUrl) => {
          if (selectedItem()?.id === node.id) {
            previewImageSrc.set(dataUrl);
          }
        })
        .catch((err) => {
          if (selectedItem()?.id === node.id) {
            previewImageError.set(
              err instanceof Error ? err.message : t("files.imagePreviewFailed"),
            );
          }
        })
        .finally(() => {
          if (selectedItem()?.id === node.id) previewLoading.set(false);
        });
    } else {
      previewText.set("");
      previewLoading.set(false);
    }
  };

  const selectSpaceFileById = async (targetId: string, notifyParent = false) => {
    const existing = spaceFiles().find((f) => f.id === targetId);
    if (existing) {
      selectSpaceFile(existing, notifyParent);
      return;
    }
    previewLoading.set(true);
    try {
      const detail = await apiClient.getKbNode(targetId);
      spaceFiles.update((list) =>
        list.some((n) => n.id === detail.id)
          ? list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n))
          : [detail, ...list],
      );
      if (props?.fileId === undefined || props.fileId === targetId) {
        selectSpaceFile(detail, notifyParent);
      }
    } catch {
      if (props?.fileId === targetId) {
        selectedItem.set(null);
        previewLoading.set(false);
      }
    }
  };

  const loadSpaceFiles = async (spaceId: string) => {
    loading.set(true);
    let docs: KbNode[] = [];
    try {
      docs = await apiClient.listKbDocuments(spaceId);
    } catch {
      docs = [];
    }
    const onlyFiles = docs.filter((n) => n.kind === "file");
    spaceFiles.set(onlyFiles);
    loading.set(false);

    if (activeFace() !== "space") return;

    // Controlled `props.fileId` takes precedence when embedded inside WorkspaceView
    if (props?.fileId !== undefined) {
      if (props.fileId === null) {
        selectedItem.set(null);
      } else {
        const controlledMatch = onlyFiles.find((f) => f.id === props.fileId);
        if (controlledMatch) {
          selectSpaceFile(controlledMatch, false);
        } else {
          await selectSpaceFileById(props.fileId, false);
        }
      }
      return;
    }

    const routeFileId = props?.initialFileId ?? activeRouteParams().fileId;
    const match =
      (routeFileId ? onlyFiles.find((f) => f.id === routeFileId) : null) ??
      onlyFiles[0] ??
      null;
    if (match) {
      selectSpaceFile(match, false);
    } else {
      selectedItem.set(null);
    }
  };

  const loadLocalDirectory = async (rootPath: string, relPath = "") => {
    if (!rootPath) {
      localEntries.set([]);
      return;
    }
    loading.set(true);
    try {
      const list = await nativeBridge.workspaceListDir(rootPath, relPath);
      localEntries.set(list);
    } catch {
      localEntries.set([]);
    } finally {
      loading.set(false);
    }
  };

  const loadTrustedFolders = async () => {
    loading.set(true);
    try {
      const list = await nativeBridge.trustList();
      trustedFolders.set(list);
      if (list.length > 0) {
        const root = activeRootPath() || list[0].path;
        activeRootPath.set(root);
        await loadLocalDirectory(root, currentRelPath());
      } else {
        activeRootPath.set("");
        localEntries.set([]);
        loading.set(false);
      }
    } catch {
      trustedFolders.set([]);
      localEntries.set([]);
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadSpaceFiles(spaceId));
  });

  // React to controlled `props.fileId` changes when embedded in WorkspaceView
  effect(() => {
    const controlledId = props?.fileId;
    if (controlledId === undefined) return;
    if (controlledId === null) {
      if (selectedItem() !== null) {
        selectedItem.set(null);
      }
      return;
    }
    if (activeFace() !== "space") {
      activeFace.set("space");
    }
    if (selectedItem()?.id === controlledId) return;
    const matched = spaceFiles().find((f) => f.id === controlledId);
    if (matched) {
      void Promise.resolve().then(() => selectSpaceFile(matched, false));
    } else if (!loading()) {
      void Promise.resolve().then(() => void selectSpaceFileById(controlledId, false));
    }
  });

  const handleTriggerNativeUpload = async () => {
    try {
      const picked = await FileDialog.openFile({
        title: t("files.uploadToSpace"),
        buttonLabel: t("files.upload"),
      });
      if (!picked) return;
      ingesting.set(true);
      try {
        const uploaded = await apiClient.uploadKbLocalFile(activeSpaceId(), picked);
        animateLayout(160);
        spaceFiles.update((list) => [uploaded, ...list]);
        if (activeFace() === "space") {
          selectSpaceFile(uploaded);
        }
        pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
      } catch (err) {
        pushToast({
          title: err instanceof Error ? err.message : t("files.uploadFailed"),
          severity: "danger",
        });
      } finally {
        ingesting.set(false);
      }
    } catch {
      // Headless environment without native OS file dialog falls back to path dialog
      ingestPath.set("");
      ingestError.set(null);
      ingestOpen.set(true);
    }
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "files" && !props?.hideSidebar) {
        void Promise.resolve().then(() => handleTriggerNativeUpload());
      }
    }
  });

  const selectLocalEntry = async (entry: WorkspaceDirEntry) => {
    const root = activeRootPath();
    if (entry.isDir) {
      currentRelPath.set(entry.path);
      await loadLocalDirectory(root, entry.path);
      return;
    }
    const fullPath = `${root.replace(/\/$/, "")}/${entry.path}`;
    const item: UnifiedFileItem = {
      id: `local:${entry.path}`,
      name: entry.name,
      path: entry.path,
      isDir: false,
      sizeBytes: entry.sizeBytes,
      updatedAt: entry.modifiedAt,
      sourceFace: "local",
    };
    selectedItem.set(item);
    previewImageSrc.set("");
    previewImageError.set(null);
    const kind = detectFilePreviewKind(entry.name);
    if (kind === "markdown" || kind === "code") {
      previewLoading.set(true);
      try {
        const res = await nativeBridge.workspaceReadFile(root, entry.path, 262144);
        previewText.set(res.content);
        previewTruncated.set(res.truncated);
      } catch (err) {
        previewText.set("");
        previewTruncated.set(false);
        pushToast({
          title: err instanceof Error ? err.message : t("files.readFailed"),
          severity: "danger",
        });
      } finally {
        previewLoading.set(false);
      }
    } else if (kind === "image") {
      previewText.set("");
      previewTruncated.set(false);
      previewLoading.set(true);
      try {
        const img = await nativeBridge.readLocalFileBase64(fullPath);
        if (selectedItem()?.id === item.id) {
          previewImageSrc.set(`data:${img.mimeType};base64,${img.base64}`);
        }
      } catch (err) {
        if (selectedItem()?.id === item.id) {
          previewImageError.set(
            err instanceof Error ? err.message : t("files.imagePreviewFailed"),
          );
        }
      } finally {
        if (selectedItem()?.id === item.id) previewLoading.set(false);
      }
    } else {
      previewText.set("");
      previewTruncated.set(false);
      previewLoading.set(false);
    }
  };

  const handleDownloadSpaceFile = async () => {
    const item = selectedItem();
    if (!item || item.sourceFace !== "space") return;
    downloading.set(true);
    try {
      const downloaded = await apiClient.downloadKbFile(item.id);
      const isText =
        downloaded.mimeType.startsWith("text/") ||
        downloaded.mimeType === "application/json" ||
        detectFilePreviewKind(item.name, downloaded.mimeType) === "markdown" ||
        detectFilePreviewKind(item.name, downloaded.mimeType) === "code";
      const fileLabel = downloaded.filename || item.name;
      if (isText) {
        const text = new TextDecoder().decode(downloaded.bytes);
        await Clipboard.writeText(text);
      } else {
        if (detectFilePreviewKind(item.name, downloaded.mimeType) === "image") {
          previewImageSrc.set(downloaded.dataUrl);
        }
        await Clipboard.writeText(downloaded.dataUrl);
      }
      pushToast({
        title: `${t("files.download")}: ${fileLabel}`,
        description: formatBytes(downloaded.bytes.byteLength),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("files.downloadFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      downloading.set(false);
    }
  };

  const displayedItems = computed<UnifiedFileItem[]>(() => {
    const q = searchCommitted().trim().toLowerCase();
    const raw: UnifiedFileItem[] =
      activeFace() === "space"
        ? spaceFiles().map((n) => ({
            id: n.id,
            name: n.title,
            path: n.slug ?? n.title,
            isDir: false,
            sizeBytes: n.size_bytes ?? 0,
            mimeType: n.mime_type,
            updatedAt: n.updated_at,
            excerpt: n.excerpt ?? null,
            inlineContent: n.content_markdown,
            sourceFace: "space" as const,
          }))
        : localEntries().map((e) => ({
            id: `local:${e.path}`,
            name: e.name,
            path: e.path,
            isDir: e.isDir,
            sizeBytes: e.sizeBytes,
            updatedAt: e.modifiedAt,
            sourceFace: "local" as const,
          }));

    if (!q) return raw;
    return raw.filter((item) => item.name.toLowerCase().includes(q));
  });

  const trustedFolderSelectItems = computed<SelectItem[]>(() =>
    trustedFolders().map((folder) => ({
      value: folder.path,
      title: folder.label ? `${folder.label} (${folder.path})` : folder.path,
    })),
  );

  const previewKind = computed(() => {
    const item = selectedItem();
    if (!item || item.isDir) return null;
    return detectFilePreviewKind(item.name, item.mimeType);
  });

  const codePreviewLanguage = computed<string>(() =>
    detectCodeLanguage(selectedItem()?.name ?? ""),
  );

  const codePreviewMarkdown = computed<string>(() =>
    buildSafeCodeBlockMarkdown(previewText(), codePreviewLanguage()),
  );

  const markdownPreviewStyles = computed(() => buildToneMarkdownStyles(typographyPrefs()));

  const previewTextMetrics = computed(() => {
    const text = previewText();
    if (!text) return null;
    const lines = text.split(/\r?\n/).length;
    return { lines, chars: text.length };
  });

  const handleOpenItem = (item: UnifiedFileItem) => {
    if (item.sourceFace === "space") {
      const node = spaceFiles().find((n) => n.id === item.id);
      if (node) selectSpaceFile(node);
    } else {
      const entry = localEntries().find((e) => `local:${e.path}` === item.id);
      if (entry) void selectLocalEntry(entry);
    }
  };

  const handleNavigateParentDir = () => {
    const rel = currentRelPath();
    if (!rel) return;
    const parts = rel.split("/").filter(Boolean);
    parts.pop();
    const parent = parts.join("/");
    currentRelPath.set(parent);
    void loadLocalDirectory(activeRootPath(), parent);
  };

  const handleRenameSpaceFile = async () => {
    const item = selectedItem();
    if (!item || item.sourceFace !== "space") return;
    const nextTitle = renameValue().trim();
    if (!nextTitle) {
      renameError.set(t("files.enterFileName"));
      return;
    }
    try {
      const updated = await apiClient.saveKbPage(item.id, { title: nextTitle });
      spaceFiles.update((list) =>
        list.map((n) => (n.id === item.id ? { ...n, ...updated } : n)),
      );
      selectedItem.set({ ...item, name: updated.title });
      renameOpen.set(false);
    } catch (err) {
      renameError.set(err instanceof Error ? err.message : t("common.renameFailed"));
    }
  };

  const handleDeleteSpaceFile = () => {
    const item = selectedItem();
    if (!item || item.sourceFace !== "space") return;
    const node = spaceFiles().find((n) => n.id === item.id);
    if (!node) return;
    const snapshot = { ...node };
    const remaining = spaceFiles().filter((n) => n.id !== snapshot.id);
    animateLayout(160);
    spaceFiles.set(remaining);
    if (remaining[0]) {
      selectSpaceFile(remaining[0]);
    } else {
      selectedItem.set(null);
    }

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteKbNode(snapshot.id, "file").catch(() => {});
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("files.deletedToast", { name: snapshot.title }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      animateLayout(160);
      spaceFiles.update((list) =>
        list.some((n) => n.id === snapshot.id) ? list : [snapshot, ...list],
      );
      selectSpaceFile(snapshot);
    });
  };

  const handleIngestSelectedLocalToSpace = async () => {
    const item = selectedItem();
    if (!item || item.sourceFace !== "local" || item.isDir) return;
    const fullPath = `${activeRootPath().replace(/\/$/, "")}/${item.path}`;
    ingesting.set(true);
    try {
      const uploaded = await apiClient.uploadKbLocalFile(activeSpaceId(), fullPath);
      animateLayout(160);
      spaceFiles.update((list) => [uploaded, ...list]);
      pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("files.uploadFailed"),
        severity: "danger",
      });
    } finally {
      ingesting.set(false);
    }
  };

  const handleConfirmPathUpload = async () => {
    const rawPath = ingestPath().trim();
    if (!rawPath) {
      ingestError.set(t("files.enterPath"));
      return;
    }
    ingesting.set(true);
    ingestError.set(null);
    const resolved =
      rawPath.startsWith("/") || !activeRootPath()
        ? rawPath
        : `${activeRootPath().replace(/\/$/, "")}/${rawPath}`;
    try {
      const uploaded = await apiClient.uploadKbLocalFile(activeSpaceId(), resolved);
      animateLayout(160);
      spaceFiles.update((list) => [uploaded, ...list]);
      if (activeFace() === "space") selectSpaceFile(uploaded);
      ingestOpen.set(false);
      ingestPath.set("");
      pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
    } catch (err) {
      ingestError.set(err instanceof Error ? err.message : t("files.uploadFailed"));
    } finally {
      ingesting.set(false);
    }
  };

  return (
    <View
      class="flex-1 flex-col bg-background overflow-hidden"
      testID={props?.hideSidebar ? "files-embedded-view" : "files-view"}
    >
      {/* Unified 46px Top Header aligned with WorkspacePageChrome & Sidebar (standalone mode only) */}
      <If when={!props?.hideSidebar}>
      <View
        class="h-[46px] shrink-0 flex-row items-center justify-between px-4 border-b border-outline/40 bg-background gap-3"
        testID="files-top-bar"
      >
        <View class="flex-row items-center gap-3 min-w-0">
          <Text class="text-lg font-semibold text-foreground">{t("files.title")}</Text>
          <ToneSegmented
            items={faceSegments()}
            value={activeFace}
            accessibilityLabel={t("files.sourceA11y")}
            onChange={(face) => {
              activeFace.set(face);
              if (face === "space") {
                const first = spaceFiles()[0];
                if (first) selectSpaceFile(first);
                else selectedItem.set(null);
              } else {
                selectedItem.set(null);
                void loadTrustedFolders();
              }
            }}
          />

          <If when={activeFace() === "local" && trustedFolders().length > 0}>
            <View class="w-[220px]">
              <StyledSelect
                items={trustedFolderSelectItems()}
                value={activeRootPath()}
                accessibilityLabel={t("files.selectTrustedDirA11y")}
                onChange={(value) => {
                  if (value) {
                    activeRootPath.set(value);
                    currentRelPath.set("");
                    void loadLocalDirectory(value, "");
                  }
                }}
              />
            </View>
            <If when={Boolean(currentRelPath())}>
              <ToneButton
                label={t("files.parentDir")}
                variant="ghost"
                size="sm"
                onPress={handleNavigateParentDir}
              />
            </If>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            testID="files-search-toggle"
            accessibilityLabel={t("files.search")}
            tooltip={<ToneTooltip label={t("files.search")} />}
            style={MOTION.press}
            class={`h-7 w-7 rounded-sm items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
            onPress={() => {
              animateLayout(180);
              const next = !searchOpen();
              searchOpen.set(next);
              if (!next) {
                searchRaw.set("");
                searchCommitted.set("");
              }
            }}
          >
            <ToneIcon name="search" size={14} class="tint-ink-secondary" />
          </Button>

          <ToneSegmented
            items={layoutSegments()}
            value={layoutMode}
            accessibilityLabel={t("files.layoutA11y")}
            onChange={(mode) => {
              animateLayout(160);
              layoutMode.set(mode);
            }}
          />

          <ToneButton
            label={t("files.uploadFile")}
            variant="primary"
            size="sm"
            busy={ingesting()}
            testID="files-ingest-btn"
            onPress={() => void handleTriggerNativeUpload()}
          />
        </View>
      </View>
      </If>

      <If when={!props?.hideSidebar && searchOpen()}>
        <View class="px-5 py-2 border-b border-border bg-surface">
          <ToneInput
            class="w-[280px]"
            value={searchRaw()}
            placeholder={t("files.filterPlaceholder")}
            autoFocus={true}
            testID="files-search-input"
            onChange={(v) => searchRaw.set(v)}
            onCommittedChange={(v) => searchCommitted.set(v)}
          />
        </View>
      </If>

      {/* Split Pane: File List/Grid (standalone only) + Native Preview */}
      <View class="flex-1 flex-row overflow-hidden">
        <If when={!props?.hideSidebar}>
        <View class="w-[320px] bg-sidebar border-r border-border flex-col" testID="files-sidebar">
          <Scroll class="flex-1" contentClass="p-2.5 gap-1">
            <If
              when={!loading() || displayedItems().length > 0}
              else={
                <View class="p-1 gap-1.5">
                  <View style={G2} class="h-9 rounded-md bg-tint-group" />
                  <View style={G2} class="h-9 rounded-md bg-tint-group" />
                  <View style={G2} class="h-9 rounded-md bg-tint-group" />
                </View>
              }
            >
              <If
                when={displayedItems().length > 0}
                else={
                  <ToneEmpty
                    title={activeFace() === "local" ? t("files.noTrustedDir") : t("files.empty")}
                    actionLabel={activeFace() === "space" ? t("files.uploadFile") : undefined}
                    onAction={
                      activeFace() === "space"
                        ? () => void handleTriggerNativeUpload()
                        : undefined
                    }
                  />
                }
              >
                <If
                  when={layoutMode() === "list"}
                  else={
                    <View class="flex-row flex-wrap gap-2" testID="files-grid-container">
                      <Each of={displayedItems()} key={(item) => item.id}>
                        {(item) => (
                          <Button
                            testID={`files-item-${item().id}`}
                            accessibilityLabel={t("files.previewA11y", { name: item().name })}
                            style={MOTION.press}
                            class={`rounded-lg p-3 gap-1.5 w-[144px] items-start active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${selectedItem()?.id === item().id ? "bg-tint-strong" : "bg-background hover:bg-tint-field"}`}
                            onPress={() => handleOpenItem(item())}
                          >
                            <FileTypeIcon name={item().name} isDir={item().isDir} size={18} />
                            <Text class="text-base font-medium text-foreground truncate w-full">
                              {item().name}
                            </Text>
                            <View class="flex-row items-center justify-between w-full gap-1">
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {item().isDir ? t("files.folder") : formatBytes(item().sizeBytes)}
                              </Text>
                              <If when={Boolean(item().updatedAt)}>
                                <Text class="text-xs text-ink-tertiary tabular-nums truncate">
                                  {formatShortDateTime(item().updatedAt)}
                                </Text>
                              </If>
                            </View>
                          </Button>
                        )}
                      </Each>
                    </View>
                  }
                >
                  <View class="gap-0.5" testID="files-list-container">
                    <Each of={displayedItems()} key={(item) => item.id}>
                      {(item) => (
                        <Button
                          testID={`files-item-${item().id}`}
                          accessibilityLabel={t("files.previewA11y", { name: item().name })}
                          style={MOTION.press}
                          class={`flex-row items-center justify-between gap-2.5 px-3 py-2 rounded-md active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${selectedItem()?.id === item().id ? "bg-tint-strong" : "hover:bg-tint-field"}`}
                          onPress={() => handleOpenItem(item())}
                        >
                          <View class="flex-row items-center gap-2 flex-1 min-w-0">
                            <FileTypeIcon name={item().name} isDir={item().isDir} size={15} />
                            <View class="flex-1 min-w-0">
                              <Text class="text-base text-foreground truncate">
                                {item().isDir ? `${item().name}/` : item().name}
                              </Text>
                              <If when={Boolean(item().updatedAt)}>
                                <Text class="text-xs text-ink-tertiary tabular-nums truncate">
                                  {formatShortDateTime(item().updatedAt)}
                                </Text>
                              </If>
                            </View>
                          </View>
                          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                            {item().isDir ? "" : formatBytes(item().sizeBytes)}
                          </Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>
              </If>
            </If>
          </Scroll>
          <View class="h-8 shrink-0 px-3 border-t border-border/60 flex-row items-center justify-between">
            <Text class="text-xs text-ink-tertiary tabular-nums" testID="files-count-label">
              {filesCopy().itemsCount(displayedItems().length)}
            </Text>
          </View>
        </View>
        </If>

        {/* Native File Preview Pane */}
        <View class="flex-1 flex-col bg-background overflow-hidden" testID="files-preview-pane">
          <If
            when={Boolean(selectedItem())}
            else={
              <View class="flex-1 items-center justify-center p-8">
                <ToneEmpty title={t("files.selectToPreview")} />
              </View>
            }
          >
            <View class="h-[46px] shrink-0 flex-row items-center justify-between px-4 border-b border-outline/40 bg-background gap-3">
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <If when={Boolean(selectedItem())}>
                  <FileTypeIcon
                    name={selectedItem()?.name ?? ""}
                    isDir={selectedItem()?.isDir}
                    size={15}
                  />
                </If>
                <Text
                  class="text-base font-semibold text-foreground truncate"
                  testID="files-preview-title"
                >
                  {selectedItem()?.name ?? ""}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                  {`${formatBytes(selectedItem()?.sizeBytes)}  ${formatShortDateTime(selectedItem()?.updatedAt)}`.trim()}
                </Text>
              </View>

              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={selectedItem()?.sourceFace === "space"}>
                  <ToneButton
                    label={t("files.download")}
                    variant="ghost"
                    size="sm"
                    busy={downloading()}
                    testID="files-download-btn"
                    onPress={() => void handleDownloadSpaceFile()}
                  />
                  <ToneButton
                    label={t("common.rename")}
                    variant="ghost"
                    size="sm"
                    testID="files-rename-btn"
                    onPress={() => {
                      renameValue.set(selectedItem()?.name ?? "");
                      renameError.set(null);
                      renameOpen.set(true);
                    }}
                  />
                  <ToneButton
                    label={t("common.delete")}
                    variant="ghost"
                    size="sm"
                    testID="files-delete-btn"
                    onPress={handleDeleteSpaceFile}
                  />
                </If>
                <If when={selectedItem()?.sourceFace === "local" && !selectedItem()?.isDir}>
                  <ToneButton
                    label={t("files.revealInFinder")}
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      const fullPath = `${activeRootPath().replace(/\/$/, "")}/${selectedItem()?.path ?? ""}`;
                      void nativeBridge.revealInFinder(fullPath);
                    }}
                  />
                  <ToneButton
                    label={t("common.open")}
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      const fullPath = `${activeRootPath().replace(/\/$/, "")}/${selectedItem()?.path ?? ""}`;
                      void nativeBridge.openLocalPath(fullPath);
                    }}
                  />
                  <ToneButton
                    label={t("files.uploadToSpaceBtn")}
                    variant="secondary"
                    size="sm"
                    busy={ingesting()}
                    testID="files-ingest-selected-btn"
                    onPress={() => void handleIngestSelectedLocalToSpace()}
                  />
                </If>
              </View>
            </View>

            <If
              when={!previewLoading()}
              else={
                <View class="p-6">
                  <Text class="text-sm text-ink-secondary">{t("files.loading")}</Text>
                </View>
              }
            >
              {/* Original Native Preview (ZC-03 unified Tone Markdown preset) */}
              <If when={previewKind() === "markdown"}>
                <Scroll class="flex-1" contentClass="p-6 items-center" testID="files-preview-markdown">
                  <View class="w-full max-w-[780px]">
                    <TextView
                      markdown={previewText() || t("files.emptyFileMd")}
                      options={TONE_MARKDOWN_STATIC_OPTIONS}
                      selectable={true}
                      classes={TONE_MARKDOWN_CLASSES}
                      styles={markdownPreviewStyles()}
                      codeBlockActions={[{ id: "copy" }]}
                    />
                  </View>
                </Scroll>
              </If>

              <If when={previewKind() === "code"}>
                <View class="flex-1 flex-col overflow-hidden" testID="files-preview-code">
                  <View class="h-9 shrink-0 px-4 bg-surface border-b border-border flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2.5 min-w-0">
                      <Text class="text-sm font-medium text-ink-secondary">
                        {codePreviewLanguage()}
                      </Text>
                      <If when={Boolean(previewTextMetrics())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {filesCopy().linesCount(previewTextMetrics()?.lines ?? 0)}
                        </Text>
                      </If>
                    </View>
                    <ToneCopyButton
                      text={() => previewText()}
                      label={filesCopy().copyCode}
                      copiedLabel={filesCopy().copiedCode}
                      size="sm"
                      testID="files-code-copy-btn"
                    />
                  </View>
                  <If when={previewTruncated()}>
                    <View class="px-4 py-1.5 bg-surface border-b border-border shrink-0">
                      <Text class="text-sm text-attention">{t("files.truncatedPreview")}</Text>
                    </View>
                  </If>
                  <Scroll class="flex-1" contentClass="p-4">
                    <TextView
                      markdown={codePreviewMarkdown()}
                      options={TONE_MARKDOWN_STATIC_OPTIONS}
                      selectable={true}
                      classes={TONE_MARKDOWN_CLASSES}
                      styles={markdownPreviewStyles()}
                      codeBlockLanguageLabel={false}
                      codeBlockActions={[{ id: "copy" }]}
                      accessibilityLabel={t("files.codePreviewA11y")}
                    />
                  </Scroll>
                </View>
              </If>

              <If when={previewKind() === "image"}>
                <View class="flex-1 items-center justify-center p-8 gap-3" testID="files-preview-image">
                  <If
                    when={Boolean(previewImageSrc())}
                    else={
                      <ToneEmpty
                        title={previewImageError() ?? t("files.imagePreviewFailed")}
                        description={selectedItem()?.name ?? ""}
                      />
                    }
                  >
                    <Image
                      src={previewImageSrc()}
                      style={G2}
                      class="w-[280px] h-[280px] rounded-xl"
                    />
                  </If>
                </View>
              </If>

              <If when={previewKind() === "binary"}>
                <View class="flex-1 items-center justify-center p-8" testID="files-preview-binary">
                  <ToneEmpty
                    title={selectedItem()?.name ?? ""}
                    description={`${selectedItem()?.mimeType ?? t("files.binaryFile")} · ${formatBytes(selectedItem()?.sizeBytes)}`}
                  />
                </View>
              </If>
            </If>
          </If>
        </View>
      </View>

      <FilesDialogs
        renameOpen={renameOpen()}
        renameValue={renameValue()}
        renameError={renameError()}
        onRenameChange={(v) => {
          renameValue.set(v);
          if (renameError()) renameError.set(null);
        }}
        onRenameClose={() => renameOpen.set(false)}
        onRenameConfirm={() => void handleRenameSpaceFile()}
        ingestOpen={ingestOpen()}
        ingestPath={ingestPath()}
        ingestError={ingestError()}
        ingesting={ingesting()}
        onIngestPathChange={(v) => {
          ingestPath.set(v);
          if (ingestError()) ingestError.set(null);
        }}
        onIngestClose={() => ingestOpen.set(false)}
        onIngestConfirm={() => void handleConfirmPathUpload()}
      />
    </View>
  );
}
