/**
 * PagesView — Codync / Notion-grade Knowledge Base view wired to real `/api/v1/kb/*` endpoints.
 *
 * Features:
 * - Real nested folder & page hierarchy CRUD (create inside selected folder, rename folder/page, delete with Undo)
 * - Native `Tree` with `reveal={true}` spring expand/collapse + smooth chevron rotation
 * - Width-locked save status indicator (`保存中…` / `已保存` / `未保存`), `⌘S` + debounced auto-save
 * - `⌘N` contextual new page, `Esc` dismisses search, CJK IME `onCompositionChange` guard
 * - Outline & Backlinks `ToneSheet` drawer with WikiLinks navigation/creation
 */
import { cleanup, computed, effect, type JSX, keymap, signal, Text, View } from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  Input,
  RichEditor,
  type RichEditorSession,
  RichImage,
  RichLink,
  StarterKit,
  TableKit,
  TaskList,
  Tree,
  type TreeEntry,
  type TreeItem,
} from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
  toastUndo,
  typographyPrefs,
} from "../lib/store";
import type { KbNode } from "../lib/types";
import { resolveMonoFontFamily } from "../lib/typography";
import {
  animateLayout,
  G2,
  MOTION,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSheet,
  ToneTooltip,
} from "../ui";
import {
  buildKbTreeItems,
  extractMarkdownHeadings,
  extractWikiLinks,
  findBacklinks,
  flattenKbNodes,
  type MarkdownHeading,
  type PageBacklink,
} from "./workspace/workspaceData";

type SaveStatus = "saved" | "dirty" | "saving";

function createPageRichSession(initialMarkdown: string): RichEditorSession {
  return createRichEditor({
    content: initialMarkdown,
    format: "markdown",
    editable: true,
    extensions: [
      StarterKit.configure({
        codeBlockHighlight: false,
        taskList: false,
        link: false,
        image: false,
      }),
      TableKit,
      CodeBlockHighlight,
      TaskList,
      RichLink,
      RichImage.configure({ inline: true }),
    ],
  });
}

export function PagesView(): JSX.Element {
  const allNodes = signal<KbNode[]>([]);
  const loading = signal<boolean>(true);
  const selectedPageId = signal<string | null>(null);
  const selectedFolderId = signal<string | null>(null);
  const expandedIds = signal<string[]>([]);

  // On-demand search toggle & per-field controlled signals (#7538)
  const searchOpen = signal<boolean>(false);
  const treeSearchRaw = signal<string>("");
  const treeSearchCommitted = signal<string>("");
  const pageTitle = signal<string>("");
  const markdownMirror = signal<string>("");
  const saveStatus = signal<SaveStatus>("saved");
  const editorComposing = signal<boolean>(false);
  const outlineDrawerOpen = signal<boolean>(false);

  // Create Page / Folder dialog signals
  const createDialogKind = signal<"none" | "page" | "folder">("none");
  const createName = signal<string>("");
  const createError = signal<string | null>(null);
  const creating = signal<boolean>(false);

  // Rename Folder / Page dialog signals
  const renameTarget = signal<KbNode | null>(null);
  const renameName = signal<string>("");
  const renameError = signal<string | null>(null);
  const renaming = signal<boolean>(false);

  const editorSession = createPageRichSession("");
  let suppressSessionSync = false;
  let lastSavedTitle = "";
  let lastSavedMarkdown = "";
  let titleComposing = false;
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  cleanup(() => {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
    editorSession.dispose();
  });

  const pagesOnly = computed<KbNode[]>(() =>
    allNodes().filter((n) => n.kind === "page"),
  );

  const selectedPage = computed<KbNode | null>(() => {
    const id = selectedPageId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "page") ?? null;
  });

  const selectedFolder = computed<KbNode | null>(() => {
    const id = selectedFolderId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "folder") ?? null;
  });

  const filteredTreeItems = computed<TreeItem[]>(() => {
    const q = treeSearchCommitted().trim().toLowerCase();
    const list = allNodes().filter((n) => n.kind === "folder" || n.kind === "page");
    if (!q) {
      return buildKbTreeItems(list, ["folder", "page"]);
    }
    return list
      .filter(
        (n) =>
          n.kind === "page" &&
          (n.title.toLowerCase().includes(q) ||
            (n.content_markdown ?? "").toLowerCase().includes(q)),
      )
      .map((n) => ({ id: n.id, label: n.title }));
  });

  const headings = computed<MarkdownHeading[]>(() =>
    extractMarkdownHeadings(markdownMirror()),
  );

  const wikiLinks = computed<string[]>(() =>
    extractWikiLinks(markdownMirror()),
  );

  const backlinks = computed<PageBacklink[]>(() => {
    const page = selectedPage();
    if (!page) return [];
    return findBacklinks(pagesOnly(), page.title, page.id);
  });

  const loadPageIntoEditor = (page: KbNode | null) => {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    suppressSessionSync = true;
    try {
      if (!page) {
        lastSavedTitle = "";
        lastSavedMarkdown = "";
        pageTitle.set("");
        markdownMirror.set("");
        editorSession.setContent("", "markdown");
        saveStatus.set("saved");
        return;
      }
      const md = page.content_markdown ?? "";
      lastSavedTitle = page.title;
      pageTitle.set(page.title);
      editorSession.setContent(md, "markdown");
      const normalized = editorSession.getMarkdown();
      lastSavedMarkdown = normalized;
      markdownMirror.set(normalized);
      saveStatus.set("saved");
    } finally {
      setTimeout(() => {
        suppressSessionSync = false;
      }, 0);
    }
  };

  const selectPageById = (pageId: string) => {
    const target = allNodes().find((n) => n.id === pageId && n.kind === "page");
    if (!target) return;
    selectedPageId.set(target.id);
    selectedFolderId.set(target.parent_id ?? target.folder_id ?? null);
    loadPageIntoEditor(target);

    if (target.content_markdown === undefined) {
      void apiClient
        .getKbNode(target.id)
        .then((detail) => {
          allNodes.update((list) =>
            list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n)),
          );
          if (selectedPageId() === detail.id) {
            loadPageIntoEditor(detail);
          }
        })
        .catch(() => {});
    }
  };

  const loadSpaceTree = async (spaceId: string) => {
    loading.set(true);
    let loaded: KbNode[] = [];
    try {
      const res = await apiClient.listKbTree(spaceId);
      loaded = flattenKbNodes(res.nodes ?? []);
    } catch {
      loaded = [];
    } finally {
      loading.set(false);
    }
    allNodes.set(loaded);

    const folderIds = loaded.filter((n) => n.kind === "folder").map((n) => n.id);
    expandedIds.set(folderIds);

    const routePageId = activeRouteParams().pageId;
    const currentId = selectedPageId();
    const targetPage =
      (routePageId ? loaded.find((n) => n.id === routePageId && n.kind === "page") : null) ??
      (currentId ? loaded.find((n) => n.id === currentId && n.kind === "page") : null) ??
      loaded.find((n) => n.kind === "page") ??
      null;
    if (targetPage) {
      selectPageById(targetPage.id);
    } else {
      selectedPageId.set(null);
      loadPageIntoEditor(null);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadSpaceTree(spaceId));
  });

  effect(() => {
    const routePageId = activeRouteParams().pageId;
    if (routePageId && routePageId !== selectedPageId()) {
      const match = allNodes().find((n) => n.id === routePageId && n.kind === "page");
      if (match) {
        void Promise.resolve().then(() => selectPageById(match.id));
      }
    }
  });

  const handleSaveCurrentPage = async (silent = false) => {
    const current = selectedPage();
    if (!current || editorComposing() || titleComposing) return;
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    const nextTitle = pageTitle().trim() || current.title;
    const nextMd = editorSession.getMarkdown();
    markdownMirror.set(nextMd);
    saveStatus.set("saving");

    try {
      const updated = await apiClient.saveKbPage(current.id, {
        title: nextTitle,
        content_markdown: nextMd,
      });
      allNodes.update((list) =>
        list.map((n) => (n.id === current.id ? { ...n, ...updated } : n)),
      );
      lastSavedTitle = nextTitle;
      lastSavedMarkdown = nextMd;
      saveStatus.set("saved");
    } catch (err) {
      saveStatus.set("dirty");
      if (!silent) {
        pushToast({
          title: err instanceof Error ? err.message : t("common.saveFailed"),
          severity: "danger",
        });
      }
    }
  };

  const scheduleAutoSave = () => {
    const currentMd = editorSession.getMarkdown();
    if (
      pageTitle().trim() === lastSavedTitle.trim() &&
      currentMd.trim() === lastSavedMarkdown.trim()
    ) {
      saveStatus.set("saved");
      return;
    }
    saveStatus.set("dirty");
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      void handleSaveCurrentPage(true);
    }, 1200);
  };

  const openCreateDialog = (kind: "page" | "folder") => {
    createName.set("");
    createError.set(null);
    createDialogKind.set(kind);
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "pages") {
        void Promise.resolve().then(() => openCreateDialog("page"));
      }
    }
  });

  keymap.bind("mod+s", () => void handleSaveCurrentPage(false), { when: "always" });
  keymap.bind(
    "escape",
    () => {
      if (searchOpen()) {
        animateLayout(180);
        searchOpen.set(false);
        treeSearchRaw.set("");
        treeSearchCommitted.set("");
      }
    },
    { when: "always" },
  );

  const handleDeleteNode = (target: KbNode) => {
    const snapshot = { ...target };
    const remaining = allNodes().filter((n) => n.id !== snapshot.id);
    animateLayout(160);
    allNodes.set(remaining);
    if (snapshot.kind === "folder") {
      if (selectedFolderId() === snapshot.id) selectedFolderId.set(null);
    } else if (selectedPageId() === snapshot.id) {
      const nextPage = remaining.find((n) => n.kind === "page") ?? null;
      selectedPageId.set(nextPage?.id ?? null);
      loadPageIntoEditor(nextPage);
    }

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteKbNode(snapshot.id, snapshot.kind).catch(() => {});
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("pages.deletedToast", { title: snapshot.title }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      animateLayout(160);
      allNodes.update((list) =>
        list.some((n) => n.id === snapshot.id) ? list : [snapshot, ...list],
      );
      if (snapshot.kind === "page") {
        selectPageById(snapshot.id);
      } else {
        selectedFolderId.set(snapshot.id);
      }
    });
  };

  const handleOpenWikiLink = async (targetTitle: string) => {
    const existing = pagesOnly().find(
      (p) => p.title.trim().toLowerCase() === targetTitle.trim().toLowerCase(),
    );
    if (existing) {
      selectPageById(existing.id);
      outlineDrawerOpen.set(false);
      return;
    }
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: targetTitle,
        kind: "page",
        parent_id: selectedFolderId(),
        content_markdown: "",
      });
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      selectPageById(created.id);
      outlineDrawerOpen.set(false);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("pages.wikilinkCreateFailed"),
        severity: "danger",
      });
    }
  };

  const handleConfirmCreate = async () => {
    const kind = createDialogKind();
    if (kind === "none") return;
    const title = createName().trim();
    if (!title) {
      createError.set(kind === "folder" ? t("pages.enterFolderName") : t("pages.enterDocTitle"));
      return;
    }
    creating.set(true);
    createError.set(null);
    const parentFolder = selectedFolderId();
    try {
      const created =
        kind === "folder"
          ? await apiClient.createKbFolder(activeSpaceId(), title, parentFolder)
          : await apiClient.createKbNode(activeSpaceId(), {
              title,
              kind: "page",
              parent_id: parentFolder,
              content_markdown: "",
            });
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      if (parentFolder && !expandedIds().includes(parentFolder)) {
        expandedIds.update((ids) => [...ids, parentFolder]);
      }
      if (kind === "page") {
        selectPageById(created.id);
      } else {
        selectedFolderId.set(created.id);
        expandedIds.update((ids) => [...ids, created.id]);
      }
      createDialogKind.set("none");
      createName.set("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.createFailed");
      createError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creating.set(false);
    }
  };

  const handleConfirmRename = async () => {
    const target = renameTarget();
    if (!target) return;
    const nextTitle = renameName().trim();
    if (!nextTitle) {
      renameError.set(t("pages.enterName"));
      return;
    }
    renaming.set(true);
    renameError.set(null);
    try {
      const updated =
        target.kind === "folder"
          ? await apiClient.updateKbFolder(target.id, { name: nextTitle })
          : await apiClient.saveKbPage(target.id, { title: nextTitle });
      animateLayout(160);
      allNodes.update((list) =>
        list.map((n) => (n.id === target.id ? { ...n, ...updated } : n)),
      );
      if (selectedPageId() === target.id) {
        pageTitle.set(updated.title);
      }
      renameTarget.set(null);
    } catch (err) {
      renameError.set(err instanceof Error ? err.message : t("common.renameFailed"));
    } finally {
      renaming.set(false);
    }
  };

  const renderTreeRow = (entry: TreeEntry): JSX.Element => (
    <View
      style={{ paddingLeft: 10 + entry.depth * 14 }}
      class="flex-row items-center gap-2 py-1.5 pr-2.5"
      testID={`pages-tree-item-${entry.id}`}
    >
      <View
        style={
          entry.folder
            ? {
                ...MOTION.chevron,
                transform: [
                  { rotate: expandedIds().includes(entry.id) ? "90deg" : "0deg" },
                ],
              }
            : undefined
        }
        class="items-center justify-center"
      >
        <ToneIcon
          name={entry.folder ? "chevron-right" : "file-text"}
          size={14}
          class="tint-ink-secondary"
        />
      </View>
      <Text class="text-sm flex-1 truncate text-foreground">{entry.label}</Text>
    </View>
  );

  const saveLabel = () => {
    const s = saveStatus();
    if (s === "saving") return t("pages.statusSaving");
    if (s === "dirty") return t("pages.statusDirty");
    return t("pages.statusSaved");
  };

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="pages-view">
      {/* Left 272px Codync Roster */}
      <View class="w-[272px] bg-sidebar border-r border-border flex-col">
        <View class="h-[54px] px-4 flex-row items-center justify-between gap-2">
          <Text class="text-base font-semibold text-foreground">{t("pages.title")}</Text>
          <View class="flex-row items-center gap-1.5">
            <Button
              testID="pages-search-toggle"
              accessibilityLabel={t("pages.search")}
              tooltip={<ToneTooltip label={t("pages.search")} />}
              style={MOTION.press}
              class={`h-8 w-8 rounded-full border border-border items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
              onPress={() => {
                animateLayout(180);
                const next = !searchOpen();
                searchOpen.set(next);
                if (!next) {
                  treeSearchRaw.set("");
                  treeSearchCommitted.set("");
                }
              }}
            >
              <ToneIcon name="search" size={14} />
            </Button>
            <Button
              testID="pages-new-folder-btn"
              accessibilityLabel={t("pages.newFolder")}
              tooltip={<ToneTooltip label={t("pages.newFolder")} />}
              style={MOTION.press}
              class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => openCreateDialog("folder")}
            >
              <ToneIcon name="folder" size={14} />
            </Button>
            <Button
              testID="pages-new-page-btn"
              accessibilityLabel={t("pages.newDoc")}
              tooltip={<ToneTooltip label={t("pages.newDoc")} shortcut="⌘N" />}
              style={MOTION.press}
              class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => openCreateDialog("page")}
            >
              <ToneIcon name="plus" size={14} />
            </Button>
          </View>
        </View>

        <If when={searchOpen()}>
          <View class="px-3 pb-2">
            <ToneInput
              value={treeSearchRaw()}
              placeholder={t("pages.filterPlaceholder")}
              autoFocus={true}
              testID="pages-tree-search"
              onChange={(v) => treeSearchRaw.set(v)}
              onCommittedChange={(v) => treeSearchCommitted.set(v)}
            />
          </View>
        </If>

        {/* Active folder context pill (only when a folder is selected, allows rename/delete) */}
        <If when={Boolean(selectedFolder())}>
          <View class="px-3 pb-1.5 flex-row items-center justify-between gap-1">
            <Text class="text-xs text-ink-tertiary truncate flex-1">
              {selectedFolder()?.title ?? ""}
            </Text>
            <ToneButton
              label={t("common.rename")}
              variant="ghost"
              size="sm"
              testID="pages-rename-folder-btn"
              onPress={() => {
                const f = selectedFolder();
                if (!f) return;
                renameTarget.set(f);
                renameName.set(f.title);
                renameError.set(null);
              }}
            />
            <ToneButton
              label={t("common.delete")}
              variant="ghost"
              size="sm"
              testID="pages-delete-folder-btn"
              onPress={() => {
                const f = selectedFolder();
                if (f) handleDeleteNode(f);
              }}
            />
          </View>
        </If>

        <View class="flex-1 overflow-hidden">
          <If
            when={!loading() || allNodes().length > 0}
            else={
              <View class="px-3 py-2 gap-1.5">
                <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
                <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
                <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
              </View>
            }
          >
            <Tree
              class="flex-1"
              listClass="px-2 pb-3 gap-0.5"
              itemClass="group rounded-[8px] bg-transparent hover:bg-tint-field selected:bg-tint-strong"
              itemStyle={G2}
              items={filteredTreeItems()}
              expanded={expandedIds()}
              selected={selectedPageId() ?? selectedFolderId()}
              reveal={true}
              accessibilityLabel={t("pages.treeA11y")}
              testID="pages-tree"
              renderItem={renderTreeRow}
              onExpandedChange={({ expanded }) => expandedIds.set(expanded)}
              onSelectedChange={({ selected }) => {
                const target = allNodes().find((n) => n.id === selected);
                if (!target) return;
                if (target.kind === "folder") {
                  selectedFolderId.set(target.id);
                  expandedIds.update((ids) =>
                    ids.includes(selected)
                      ? ids.filter((id) => id !== selected)
                      : [...ids, selected],
                  );
                } else if (target.kind === "page") {
                  selectPageById(selected);
                }
              }}
              onAction={({ id }) => selectPageById(id)}
              empty={
                <View class="px-4 py-6">
                  <Text class="text-xs text-ink-tertiary">{t("pages.emptyTree")}</Text>
                </View>
              }
            />
          </If>
        </View>
      </View>

      {/* Main Editor Canvas */}
      <View class="flex-1 flex-col bg-background overflow-hidden">
        <If
          when={Boolean(selectedPage())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("pages.emptyCanvas")}
                actionLabel={t("pages.newDoc")}
                onAction={() => openCreateDialog("page")}
              />
            </View>
          }
        >
          {/* Single Minimal 46px Top Bar with width-locked save status */}
          <View class="h-[46px] flex-row items-center justify-between px-6 border-b border-border gap-3">
            <View class="w-[72px] flex-row items-center gap-2">
              <View
                class={`h-1.5 w-1.5 rounded-full transition-colors duration-150 ${saveStatus() === "dirty" ? "bg-warning" : "bg-added"}`}
              />
              <Text class="text-xs text-ink-tertiary" testID="pages-save-status">
                {saveLabel()}
              </Text>
            </View>

            <View class="flex-row items-center gap-1.5">
              <ToneButton
                label={t("pages.outline")}
                variant="ghost"
                size="sm"
                testID="pages-outline-btn"
                onPress={() => {
                  animateLayout(180);
                  outlineDrawerOpen.set(true);
                }}
              />
              <ToneButton
                label={t("common.delete")}
                variant="ghost"
                size="sm"
                testID="pages-delete-btn"
                onPress={() => {
                  const p = selectedPage();
                  if (p) handleDeleteNode(p);
                }}
              />
              <ToneButton
                label={t("common.save")}
                variant="primary"
                size="sm"
                class="min-w-[60px]"
                busy={saveStatus() === "saving"}
                testID="pages-save-btn"
                onPress={() => void handleSaveCurrentPage(false)}
              />
            </View>
          </View>

          {/* Centered Reading Column: Inline Title + Native RichEditor */}
          <View class="flex-1 px-10 pt-6 pb-4 max-w-[820px] w-full self-center flex-col gap-3 overflow-hidden">
            <Input
              value={pageTitle()}
              placeholder={t("pages.untitled")}
              accessibilityLabel={t("pages.docTitleA11y")}
              testID="pages-title-input"
              style={{ fontWeight: typographyPrefs().headingFontWeight }}
              class="text-2xl font-semibold text-foreground placeholder:text-ink-tertiary bg-transparent py-1"
              onCompositionChange={({ composing }) => {
                titleComposing = composing;
                if (!composing) scheduleAutoSave();
              }}
              onChange={({ value }) => {
                pageTitle.set(value);
                if (!titleComposing) scheduleAutoSave();
              }}
            />

            <RichEditor
              class="flex-1"
              editor={editorSession}
              editable={true}
              placeholder={t("pages.startWriting")}
              accessibilityLabel={t("pages.editorA11y")}
              testID="pages-rich-editor"
              classes={{
                root: "text-foreground",
                content: "text-foreground",
                caret: "bg-foreground",
                placeholder: "text-ink-tertiary",
                selection: "bg-tint-strong",
                nodes: {
                  "heading[level=1]": "text-2xl font-semibold text-foreground",
                  "heading[level=2]": "text-xl font-semibold text-foreground",
                  "heading[level=3]": "text-lg font-medium text-foreground",
                  paragraph: "text-base text-foreground",
                  codeBlock: "bg-code-bg rounded-md p-3 font-mono text-sm text-foreground",
                },
                marks: {
                  bold: "font-semibold text-foreground",
                  code: "bg-code-bg px-1 rounded-sm font-mono text-sm text-foreground",
                  link: "text-cobalt underline",
                },
              }}
              styles={{
                root: { fontWeight: typographyPrefs().uiFontWeight },
                content: { fontWeight: typographyPrefs().uiFontWeight },
                nodes: {
                  "heading[level=1]": { fontWeight: typographyPrefs().headingFontWeight },
                  "heading[level=2]": { fontWeight: typographyPrefs().headingFontWeight },
                  "heading[level=3]": { fontWeight: typographyPrefs().headingFontWeight },
                  codeBlock: {
                    fontSize: typographyPrefs().codeFontSize,
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                  },
                },
              }}
              onCompositionChange={({ composing }) => {
                editorComposing.set(composing);
                if (!composing && !suppressSessionSync) {
                  markdownMirror.set(editorSession.getMarkdown());
                  scheduleAutoSave();
                }
              }}
              onChange={() => {
                if (suppressSessionSync || editorComposing()) return;
                markdownMirror.set(editorSession.getMarkdown());
                scheduleAutoSave();
              }}
            />
          </View>
        </If>
      </View>

      {/* Outline & Backlinks Drawer */}
      <ToneSheet
        open={outlineDrawerOpen()}
        title={t("pages.outlineAndBacklinks")}
        subtitle={selectedPage()?.title ?? ""}
        widthClass="w-[360px]"
        onClose={() => outlineDrawerOpen.set(false)}
      >
        <View class="gap-2" testID="pages-outline-section">
          <Text class="text-xs font-medium text-ink-tertiary">{t("pages.outline")}</Text>
          <If
            when={headings().length > 0}
            else={<Text class="text-xs text-ink-tertiary">{t("pages.noHeadings")}</Text>}
          >
            <View class="gap-1">
              <Each of={headings()} key={(h) => h.id}>
                {(heading) => (
                  <View
                    class="py-1 px-2 rounded-sm"
                    style={{ paddingLeft: 8 + (heading().level - 1) * 14 }}
                  >
                    <Text class="text-sm text-foreground truncate">{heading().text}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>

        <If when={wikiLinks().length > 0}>
          <View class="gap-2 pt-3 border-t border-border">
            <Text class="text-xs font-medium text-ink-tertiary">{t("pages.wikilinks")}</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={wikiLinks()} key={(link) => link}>
                {(link) => (
                  <Button
                    testID={`pages-wikilink-${link()}`}
                    accessibilityLabel={t("pages.jumpToA11y", { target: link() })}
                    style={MOTION.press}
                    class="px-2.5 py-1 rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
                    onPress={() => void handleOpenWikiLink(link())}
                  >
                    <Text class="text-xs font-medium text-cobalt">{`[[${link()}]]`}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        <View class="gap-2 pt-3 border-t border-border" testID="pages-backlinks-section">
          <Text class="text-xs font-medium text-ink-tertiary">{t("pages.backlinks")}</Text>
          <If
            when={backlinks().length > 0}
            else={<Text class="text-xs text-ink-tertiary">{t("pages.noBacklinks")}</Text>}
          >
            <View class="gap-1.5">
              <Each of={backlinks()} key={(b) => b.pageId}>
                {(link) => (
                  <Button
                    testID={`pages-backlink-${link().pageId}`}
                    accessibilityLabel={t("home.openDocA11y", { title: link().pageTitle })}
                    style={MOTION.press}
                    class="rounded-[12px] bg-surface p-3 gap-1 items-start hover:bg-tint-field active:scale-[0.98]"
                    onPress={() => {
                      selectPageById(link().pageId);
                      outlineDrawerOpen.set(false);
                    }}
                  >
                    <Text class="text-sm font-medium text-foreground">{link().pageTitle}</Text>
                    <Text class="text-xs text-ink-secondary line-clamp-2">
                      {link().snippet}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>
      </ToneSheet>

      {/* Create Page / Folder Dialog */}
      <ToneDialog
        open={createDialogKind() !== "none"}
        title={createDialogKind() === "folder" ? t("pages.newFolder") : t("pages.newDoc")}
        description={
          selectedFolder()
            ? t("pages.underFolder", { name: selectedFolder()?.title ?? "" })
            : undefined
        }
        testID="pages-create-dialog"
        onClose={() => createDialogKind.set("none")}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => createDialogKind.set("none")}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creating()}
              testID="pages-confirm-create"
              onPress={() => void handleConfirmCreate()}
            />
          </View>
        }
      >
        <ToneInput
          label={createDialogKind() === "folder" ? t("pages.nameLabel") : t("pages.titleLabel")}
          value={createName()}
          placeholder={
            createDialogKind() === "folder"
              ? t("pages.folderNamePlaceholder")
              : t("pages.docTitlePlaceholder")
          }
          error={createError()}
          autoFocus={true}
          testID="pages-create-name-input"
          onChange={(v) => {
            createName.set(v);
            if (createError()) createError.set(null);
          }}
          onSubmit={() => void handleConfirmCreate()}
        />
      </ToneDialog>

      {/* Rename Folder / Page Dialog */}
      <ToneDialog
        open={Boolean(renameTarget())}
        title={
          renameTarget()?.kind === "folder" ? t("pages.renameFolder") : t("pages.renameDoc")
        }
        testID="pages-rename-dialog"
        onClose={() => renameTarget.set(null)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => renameTarget.set(null)} />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={renaming()}
              testID="pages-confirm-rename"
              onPress={() => void handleConfirmRename()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={renameName()}
          error={renameError()}
          autoFocus={true}
          testID="pages-rename-input"
          onChange={(v) => {
            renameName.set(v);
            if (renameError()) renameError.set(null);
          }}
          onSubmit={() => void handleConfirmRename()}
        />
      </ToneDialog>
    </View>
  );
}
