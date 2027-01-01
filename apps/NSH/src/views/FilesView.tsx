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
import { resolvedLocale, t } from "../lib/i18n";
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
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { StyledSelect } from "./workspace/StyledSelect";
import {
  detectCodeLanguage,
  detectFilePreviewKind,
  extractMarkdownHeadings,
  formatBytes,
  formatShortDateTime,
  stripMarkdownSummary,
} from "./workspace/workspaceData";

type FilesFace = "space" | "local";
type FilesLayout = "list" | "grid";
export type FilePreviewFace = "preview" | "refinery";

export interface FileRefinerySummary {
  summary: string;
  source: "excerpt" | "derived" | "empty";
  headings: { id: string; level: 1 | 2 | 3; text: string }[];
  lines: number;
  chars: number;
  previewKind: ReturnType<typeof detectFilePreviewKind>;
}

export interface DualSidedFileCardProps {
  name: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  updatedAt?: string | null;
  excerpt?: string | null;
  contentText?: string | null;
  imageSrc?: string | null;
  defaultFace?: FilePreviewFace;
  onOpenFull?: () => void;
}

export interface FilesViewProps {
  initialFileId?: string | null;
  defaultPreviewFace?: FilePreviewFace;
  onSelectFile?: (fileId: string) => void;
}

/**
 * Wraps source code in a collision-safe fenced Markdown block so native `<TextView>`
 * applies unified `TONE_MARKDOWN_CLASSES` + `syntax.*` highlighting even if the file
 * contains embedded triple backticks (ZC-03).
 */
export function buildSafeCodeBlockMarkdown(code: string, language: string): string {
  let maxTicks = 0;
  const matches = code.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxTicks) maxTicks = run.length;
    }
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  const safeLang = language.replace(/[^a-zA-Z0-9_+-]/g, "") || "text";
  return `${fence}${safeLang}\n${code}\n${fence}`;
}

/**
 * Pure structured summary helper shared by `FilesView` and `DualSidedFileCard` embeds (W26).
 */
export function buildFileRefinerySummary(opts: {
  name: string;
  mimeType?: string | null;
  excerpt?: string | null;
  contentText?: string | null;
}): FileRefinerySummary {
  const previewKind = detectFilePreviewKind(opts.name, opts.mimeType);
  const text = (opts.contentText ?? "").trim();
  const explicitExcerpt = (opts.excerpt ?? "").trim();
  const headings = previewKind === "markdown" && text ? extractMarkdownHeadings(text) : [];
  const lines = text ? text.split(/\r?\n/).length : 0;
  const chars = text.length;

  if (explicitExcerpt) {
    return { summary: explicitExcerpt, source: "excerpt", headings, lines, chars, previewKind };
  }
  if (text) {
    return {
      summary: stripMarkdownSummary(text, 220),
      source: "derived",
      headings,
      lines,
      chars,
      previewKind,
    };
  }
  return { summary: "", source: "empty", headings, lines: 0, chars: 0, previewKind };
}

/**
 * Lightweight reusable Dual-Sided File Card (Original Preview <-> Refinery Structured Summary)
 * exported for document `fdb-embed` cards and workspace overlays (W26).
 */
export function DualSidedFileCard(props: DualSidedFileCardProps): JSX.Element {
  const face = signal<FilePreviewFace>(props.defaultFace ?? "preview");
  const info = computed<FileRefinerySummary>(() =>
    buildFileRefinerySummary({
      name: props.name,
      mimeType: props.mimeType,
      excerpt: props.excerpt,
      contentText: props.contentText,
    }),
  );

  return (
    <View
      testID="dual-sided-file-card"
      style={G2}
      class="rounded-lg border border-border bg-surface overflow-hidden flex-col"
    >
      <View class="px-3.5 py-2 border-b border-border bg-background flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <FileTypeIcon name={props.name} size={15} />
          <Text class="text-sm font-semibold text-foreground truncate">{props.name}</Text>
          <If when={typeof props.sizeBytes === "number"}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {formatBytes(props.sizeBytes)}
            </Text>
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneSegmented
            items={previewFaceSegments()}
            value={face}
            accessibilityLabel={filesCopy().previewFaceA11y}
            onChange={(next) => face.set(next)}
          />
          <If when={Boolean(props.onOpenFull)}>
            <Button
              testID="dual-sided-file-card-open"
              accessibilityLabel={t("common.open")}
              style={MOTION.press}
              class="h-6 w-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95]"
              onPress={() => props.onOpenFull?.()}
            >
              <ToneIcon name="external-link" size={12} class="tint-ink-secondary" />
            </Button>
          </If>
        </View>
      </View>

      <If when={face() === "preview"}>
        <View class="p-3.5 bg-background gap-2" testID="dual-sided-file-card-preview">
          <If when={info().previewKind === "image" && Boolean(props.imageSrc)}>
            <Image
              src={props.imageSrc ?? ""}
              style={{ height: 160 }}
              class="w-full rounded-md bg-surface border border-border"
            />
          </If>
          <If
            when={Boolean(props.contentText?.trim())}
            else={
              <If when={!(info().previewKind === "image" && Boolean(props.imageSrc))}>
                <Text class="text-xs text-ink-tertiary">
                  {`${props.mimeType ?? t("files.binaryFile")} · ${formatBytes(props.sizeBytes)}`}
                </Text>
              </If>
            }
          >
            <Text class="text-xs text-ink-secondary line-clamp-6">
              {props.contentText ?? ""}
            </Text>
          </If>
        </View>
      </If>

      <If when={face() === "refinery"}>
        <View class="p-3.5 bg-background gap-2.5" testID="dual-sided-file-card-refinery">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="sparkles" size={12} class="tint-ink-secondary" />
            <Text class="text-xs font-medium text-ink-secondary">
              {info().source === "excerpt"
                ? filesCopy().refinerySourceExcerpt
                : filesCopy().refineryDerivedExcerpt}
            </Text>
          </View>
          <Text class="text-sm text-foreground">
            {info().summary || filesCopy().refineryNoExcerpt}
          </Text>
          <If when={info().headings.length > 0}>
            <View class="gap-1 pt-1 border-t border-border/60">
              <Each of={info().headings.slice(0, 4)} key={(h) => h.id}>
                {(h) => (
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-xs text-ink-tertiary tabular-nums">{`H${h().level}`}</Text>
                    <Text class="text-xs text-ink-secondary truncate">{h().text}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function filesCopy() {
  const zh = resolvedLocale() === "zh-CN";
  return zh
    ? {
        previewFaceOriginal: "原件预览",
        previewFaceRefinery: "Refinery 摘要",
        previewFaceA11y: "切换原件预览与 Refinery 摘要",
        refineryHeading: "Refinery 结构化摘要",
        refinerySourceExcerpt: "已提取摘要",
        refineryDerivedExcerpt: "自动内容提要",
        refineryNoExcerpt: "当前文件尚无 Refinery 提取摘要，可切换回原件预览或等待索引完成后查看。",
        refineryCopySummary: "复制摘要",
        refineryCopiedToast: "已复制摘要",
        refineryOutline: "文档结构大纲",
        refineryMetaFormat: "格式",
        refineryMetaSize: "大小",
        refineryMetaUpdated: "更新时间",
        refineryMetaLines: "行数 / 字符",
        refineryBackToPreview: "查看原件",
        copyCode: "复制代码",
        copiedCode: "已复制",
        linesCount: (n: number) => `${n} 行`,
        itemsCount: (n: number) => `${n} 个项目`,
      }
    : {
        previewFaceOriginal: "Preview",
        previewFaceRefinery: "Refinery",
        previewFaceA11y: "Switch between original preview and Refinery summary",
        refineryHeading: "Refinery Structured Summary",
        refinerySourceExcerpt: "Extracted Summary",
        refineryDerivedExcerpt: "Derived Excerpt",
        refineryNoExcerpt:
          "No Refinery summary is indexed for this file yet. Switch back to Original Preview to inspect the source file.",
        refineryCopySummary: "Copy summary",
        refineryCopiedToast: "Summary copied",
        refineryOutline: "Document Outline",
        refineryMetaFormat: "Format",
        refineryMetaSize: "Size",
        refineryMetaUpdated: "Updated",
        refineryMetaLines: "Lines / Chars",
        refineryBackToPreview: "View Original",
        copyCode: "Copy code",
        copiedCode: "Copied",
        linesCount: (n: number) => `${n} lines`,
        itemsCount: (n: number) => `${n} items`,
      };
}

const previewFaceSegments = (): readonly ToneSegmentedItem<FilePreviewFace>[] => [
  { value: "preview", label: filesCopy().previewFaceOriginal, testID: "files-preview-face-original" },
  { value: "refinery", label: filesCopy().previewFaceRefinery, testID: "files-preview-face-refinery" },
];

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
  const previewFace = signal<FilePreviewFace>(props?.defaultPreviewFace ?? "preview");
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

  const selectSpaceFile = (node: KbNode) => {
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
    previewFace.set(props?.defaultPreviewFace ?? "preview");
    props?.onSelectFile?.(node.id);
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

    const routeFileId = props?.initialFileId ?? activeRouteParams().fileId;
    const match =
      (routeFileId ? onlyFiles.find((f) => f.id === routeFileId) : null) ??
      onlyFiles[0] ??
      null;
    if (activeFace() === "space") {
      if (match) {
        selectSpaceFile(match);
      } else {
        selectedItem.set(null);
      }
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
      if (req.route === "files") {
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

  const refinerySummaryText = computed<string>(() => {
    const item = selectedItem();
    if (!item) return "";
    if (item.excerpt && item.excerpt.trim()) return item.excerpt.trim();
    const text = previewText();
    if (text && text.trim()) return stripMarkdownSummary(text, 320);
    return "";
  });

  const refineryHeadings = computed(() => {
    if (previewKind() !== "markdown") return [];
    return extractMarkdownHeadings(previewText());
  });

  const refineryTextMetrics = computed(() => {
    const text = previewText();
    if (!text) return null;
    const lines = text.split(/\r?\n/).length;
    return { lines, chars: text.length };
  });

  const handleCopyRefinerySummary = async () => {
    const summary = refinerySummaryText();
    if (!summary) return;
    try {
      await Clipboard.writeText(summary);
      pushToast({ title: filesCopy().refineryCopiedToast, severity: "success", timeout: 2200 });
    } catch {
      // ignore clipboard errors
    }
  };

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
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="files-view">
      {/* Unified 46px Top Header aligned with WorkspacePageChrome & Sidebar */}
      <View
        class="h-[46px] shrink-0 flex-row items-center justify-between px-4 border-b border-outline/40 bg-background gap-3"
        testID="files-top-bar"
      >
        <View class="flex-row items-center gap-3 min-w-0">
          <Text class="text-sm font-semibold text-foreground">{t("files.title")}</Text>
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

      <If when={searchOpen()}>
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

      {/* Split Pane: File List/Grid + Native Preview */}
      <View class="flex-1 flex-row overflow-hidden">
        <View class="w-[320px] bg-sidebar border-r border-border flex-col">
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
                            <Text class="text-sm font-medium text-foreground truncate w-full">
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
                              <Text class="text-sm text-foreground truncate">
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

        {/* Native Dual-Face Preview & Refinery Summary Pane */}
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
                  class="text-sm font-semibold text-foreground truncate"
                  testID="files-preview-title"
                >
                  {selectedItem()?.name ?? ""}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                  {`${formatBytes(selectedItem()?.sizeBytes)}  ${formatShortDateTime(selectedItem()?.updatedAt)}`.trim()}
                </Text>
              </View>

              <View class="flex-row items-center gap-1.5 shrink-0">
                <ToneSegmented
                  items={previewFaceSegments()}
                  value={previewFace}
                  accessibilityLabel={filesCopy().previewFaceA11y}
                  onChange={(face) => previewFace.set(face)}
                />

                <View class="w-[1px] h-4 bg-border mx-0.5" />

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
              {/* Dual Face B: Refinery Structured Summary View */}
              <If when={previewFace() === "refinery"}>
                <Scroll class="flex-1" contentClass="p-6 items-center" testID="files-preview-refinery">
                  <View class="w-full max-w-[740px] gap-5">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2">
                        <ToneIcon name="sparkles" size={15} class="tint-ink-secondary" />
                        <Text class="text-base font-semibold text-foreground">
                          {filesCopy().refineryHeading}
                        </Text>
                      </View>
                      <If when={Boolean(refinerySummaryText())}>
                        <ToneButton
                          label={filesCopy().refineryCopySummary}
                          variant="secondary"
                          size="sm"
                          testID="files-refinery-copy-btn"
                          onPress={() => void handleCopyRefinerySummary()}
                        />
                      </If>
                    </View>

                    {/* Structured Metadata Strip (90/9/1 paper surface + tabular-nums) */}
                    <View
                      style={G2}
                      class="rounded-lg bg-surface border border-border/70 p-4 flex-row flex-wrap gap-6"
                    >
                      <View class="gap-0.5 min-w-[110px]">
                        <Text class="text-xs text-ink-tertiary">{filesCopy().refineryMetaFormat}</Text>
                        <Text class="text-sm font-medium text-foreground">
                          {selectedItem()?.mimeType ?? (previewKind() ?? "file")}
                        </Text>
                      </View>
                      <View class="gap-0.5 min-w-[90px]">
                        <Text class="text-xs text-ink-tertiary">{filesCopy().refineryMetaSize}</Text>
                        <Text class="text-sm font-medium text-foreground tabular-nums">
                          {formatBytes(selectedItem()?.sizeBytes)}
                        </Text>
                      </View>
                      <If when={Boolean(selectedItem()?.updatedAt)}>
                        <View class="gap-0.5 min-w-[120px]">
                          <Text class="text-xs text-ink-tertiary">{filesCopy().refineryMetaUpdated}</Text>
                          <Text class="text-sm font-medium text-foreground tabular-nums">
                            {formatShortDateTime(selectedItem()?.updatedAt)}
                          </Text>
                        </View>
                      </If>
                      <If when={Boolean(refineryTextMetrics())}>
                        <View class="gap-0.5 min-w-[110px]">
                          <Text class="text-xs text-ink-tertiary">{filesCopy().refineryMetaLines}</Text>
                          <Text class="text-sm font-medium text-foreground tabular-nums">
                            {`${refineryTextMetrics()?.lines ?? 0} / ${refineryTextMetrics()?.chars ?? 0}`}
                          </Text>
                        </View>
                      </If>
                    </View>

                    {/* Extracted / Derived Summary Card */}
                    <View
                      style={G2}
                      class="rounded-lg bg-surface border border-border/70 p-4 gap-2"
                    >
                      <Text class="text-xs font-medium text-ink-secondary">
                        {selectedItem()?.excerpt
                          ? filesCopy().refinerySourceExcerpt
                          : filesCopy().refineryDerivedExcerpt}
                      </Text>
                      <If
                        when={Boolean(refinerySummaryText())}
                        else={
                          <View class="gap-3 py-1">
                            <Text class="text-sm text-ink-secondary">
                              {filesCopy().refineryNoExcerpt}
                            </Text>
                            <View class="flex-row">
                              <ToneButton
                                label={filesCopy().refineryBackToPreview}
                                variant="secondary"
                                size="sm"
                                onPress={() => previewFace.set("preview")}
                              />
                            </View>
                          </View>
                        }
                      >
                        <Text class="text-sm text-foreground leading-relaxed">
                          {refinerySummaryText()}
                        </Text>
                      </If>
                    </View>

                    {/* Document Outline (Markdown files) */}
                    <If when={refineryHeadings().length > 0}>
                      <View
                        style={G2}
                        class="rounded-lg bg-surface border border-border/70 p-4 gap-2"
                      >
                        <Text class="text-xs font-medium text-ink-secondary">
                          {filesCopy().refineryOutline}
                        </Text>
                        <View class="gap-1">
                          <Each of={refineryHeadings()} key={(h) => h.id}>
                            {(heading) => (
                              <View
                                class={`flex-row items-center gap-2 py-0.5 ${
                                  heading().level === 2
                                    ? "pl-3"
                                    : heading().level === 3
                                      ? "pl-6"
                                      : ""
                                }`}
                              >
                                <Text class="text-xs text-ink-tertiary tabular-nums">
                                  {`H${heading().level}`}
                                </Text>
                                <Text class="text-sm text-foreground truncate">
                                  {heading().text}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>
                  </View>
                </Scroll>
              </If>

              {/* Dual Face A: Original Native Preview (ZC-03 unified Tone Markdown preset) */}
              <If when={previewFace() === "preview" && previewKind() === "markdown"}>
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

              <If when={previewFace() === "preview" && previewKind() === "code"}>
                <View class="flex-1 flex-col overflow-hidden" testID="files-preview-code">
                  <View class="h-9 shrink-0 px-4 bg-surface border-b border-border flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2.5 min-w-0">
                      <Text class="text-xs font-medium text-ink-secondary">
                        {codePreviewLanguage()}
                      </Text>
                      <If when={Boolean(refineryTextMetrics())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {filesCopy().linesCount(refineryTextMetrics()?.lines ?? 0)}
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
                      <Text class="text-xs text-attention">{t("files.truncatedPreview")}</Text>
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

              <If when={previewFace() === "preview" && previewKind() === "image"}>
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

              <If when={previewFace() === "preview" && previewKind() === "binary"}>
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

      {/* Rename Space File Dialog */}
      <ToneDialog
        open={renameOpen()}
        title={t("files.renameFile")}
        testID="files-rename-dialog"
        onClose={() => renameOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => renameOpen.set(false)} />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              testID="files-confirm-rename-btn"
              onPress={() => void handleRenameSpaceFile()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("files.fileNameLabel")}
          value={renameValue()}
          error={renameError()}
          autoFocus={true}
          onChange={(v) => {
            renameValue.set(v);
            if (renameError()) renameError.set(null);
          }}
          onSubmit={() => void handleRenameSpaceFile()}
        />
      </ToneDialog>

      {/* Fallback Path Upload Dialog */}
      <ToneDialog
        open={ingestOpen()}
        title={t("files.uploadFile")}
        testID="files-ingest-dialog"
        onClose={() => ingestOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => ingestOpen.set(false)} />
            <ToneButton
              label={t("files.upload")}
              variant="primary"
              busy={ingesting()}
              testID="files-confirm-ingest-btn"
              onPress={() => void handleConfirmPathUpload()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("files.filePathLabel")}
          value={ingestPath()}
          placeholder={t("files.filePathPlaceholder")}
          error={ingestError()}
          autoFocus={true}
          testID="files-ingest-path-input"
          onChange={(v) => {
            ingestPath.set(v);
            if (ingestError()) ingestError.set(null);
          }}
          onSubmit={() => void handleConfirmPathUpload()}
        />
      </ToneDialog>
    </View>
  );
}
