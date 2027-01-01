/**
 * Unit tests for W4 (creatable workspace kinds & default icons),
 * W11 (tree drag-and-drop reorder & cycle protection),
 * W12 (navigation history stack, trash partitioning, and workspace shortcuts).
 */
import { describe, expect, test } from "nsh/test";
import {
  getWorkspaceShortcutLabel,
  isEditableEventTarget,
  isImeComposingEvent,
  matchWorkspaceShortcut,
  registerWorkspaceShortcuts,
  WORKSPACE_SHORTCUT_MAP,
  WORKSPACE_SHORTCUTS,
} from "../../lib/shortcuts";
import type { MemoryEntry, WorkspaceNode } from "../../lib/types";
import {
  buildFlatMoveDestinations,
  buildReorderItemsAfterDrop,
  buildWorkspaceTreeItems,
  canDropWorkspaceNode,
  canGoBackNav,
  canGoForwardNav,
  computeSiblingReorderItems,
  computeTreeDropPlan,
  CREATABLE_WORKSPACE_KINDS,
  createNavHistory,
  createPendingDeleteQueue,
  defaultIconNameForWorkspaceKind,
  filterWorkspaceNodes,
  getCurrentNavNodeId,
  getSiblingMoveState,
  goBackNavHistory,
  goForwardNavHistory,
  isFolderLikeWorkspaceNode,
  isVirtualMemoryFileNode,
  isVirtualMemoryFolderNode,
  isVirtualMemoryNode,
  isWorkspaceDescendant,
  matchMemoryProjectionEntries,
  MEMORY_PROJECTION_FILE_KIND,
  MEMORY_PROJECTION_FOLDER_KIND,
  parseMemoryProjectionUri,
  partitionWorkspaceTrash,
  pushNavHistory,
  registerOrResolveWorkspaceNode,
  WORKSPACE_EMPTY_CHILD_PREFIX,
  WORKSPACE_NAV_HISTORY_MAX_ENTRIES,
} from "./workspaceData";

function makeNode(
  id: string,
  overrides: Partial<WorkspaceNode> = {},
): WorkspaceNode {
  return {
    id,
    space_id: "space-1",
    parent_id: null,
    position: 1000,
    provider_plugin: "core.workspace",
    node_kind: "page",
    target_uri: `fdb://space-1/page/${id}`,
    title_cache: `Node ${id}`,
    icon: null,
    is_pinned: false,
    archived_at: null,
    updated_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("W4: Creatable workspace kinds & default icon names", () => {
  test("CREATABLE_WORKSPACE_KINDS exposes only page, table, and file without folder", () => {
    const kinds = CREATABLE_WORKSPACE_KINDS.map((item) => item.kind);
    expect(kinds).toEqual(["page", "table", "file"]);
    expect(kinds.includes("folder" as never)).toBe(false);

    const byKind = Object.fromEntries(CREATABLE_WORKSPACE_KINDS.map((m) => [m.kind, m]));
    expect(byKind.page.icon).toBe("file-text");
    expect(byKind.table.icon).toBe("table-2");
    expect(byKind.file.icon).toBe("paperclip");

    for (const meta of CREATABLE_WORKSPACE_KINDS) {
      expect(meta.titleZh.length > 0).toBe(true);
      expect(meta.titleEn.length > 0).toBe(true);
      expect(meta.descZh.length > 0).toBe(true);
      expect(meta.descEn.length > 0).toBe(true);
    }
  });

  test("defaultIconNameForWorkspaceKind maps all known kinds and falls back cleanly", () => {
    expect(defaultIconNameForWorkspaceKind("page")).toBe("file-text");
    expect(defaultIconNameForWorkspaceKind("table")).toBe("table-2");
    expect(defaultIconNameForWorkspaceKind("file")).toBe("paperclip");
    expect(defaultIconNameForWorkspaceKind("folder")).toBe("folder");
    expect(defaultIconNameForWorkspaceKind("meeting")).toBe("mic");
    expect(defaultIconNameForWorkspaceKind("calendar")).toBe("calendar");
    expect(defaultIconNameForWorkspaceKind("TABLE")).toBe("table-2");
    expect(defaultIconNameForWorkspaceKind("unknown-plugin-kind")).toBe("file-text");
    expect(defaultIconNameForWorkspaceKind("")).toBe("file-text");
  });
});

describe("W11: Tree drag-and-drop validation & reorder", () => {
  const sampleTree = (): WorkspaceNode[] => [
    makeNode("a", { parent_id: null, position: 1000, title_cache: "A" }),
    makeNode("b", { parent_id: null, position: 2000, title_cache: "B" }),
    makeNode("c", { parent_id: null, position: 3000, title_cache: "C" }),
    makeNode("a1", { parent_id: "a", position: 1000, title_cache: "A1" }),
    makeNode("a2", { parent_id: "a", position: 2000, title_cache: "A2" }),
    makeNode("a1x", { parent_id: "a1", position: 1000, title_cache: "A1X" }),
    makeNode("trashed", {
      parent_id: null,
      position: 4000,
      archived_at: "2027-01-01T00:00:00Z",
    }),
  ];

  test("isWorkspaceDescendant detects direct/deep descendants and resists cycles", () => {
    const nodes = sampleTree();
    expect(isWorkspaceDescendant(nodes, "a", "a1")).toBe(true);
    expect(isWorkspaceDescendant(nodes, "a", "a1x")).toBe(true);
    expect(isWorkspaceDescendant(nodes, "a1", "a1x")).toBe(true);

    // Self and reverse relationships are not descendants
    expect(isWorkspaceDescendant(nodes, "a", "a")).toBe(false);
    expect(isWorkspaceDescendant(nodes, "a1", "a")).toBe(false);
    expect(isWorkspaceDescendant(nodes, "b", "a1")).toBe(false);
    expect(isWorkspaceDescendant(nodes, "a", "missing")).toBe(false);

    // Corrupted pre-existing cycle does not infinite-loop
    const cyclic = [
      makeNode("x", { parent_id: "y" }),
      makeNode("y", { parent_id: "x" }),
      makeNode("z", { parent_id: null }),
    ];
    expect(isWorkspaceDescendant(cyclic, "z", "x")).toBe(false);
    expect(isWorkspaceDescendant(cyclic, "y", "x")).toBe(true);
  });

  test("canDropWorkspaceNode enforces existence, self-drop, archived, and cycle guards", () => {
    const nodes = sampleTree();

    // Self-drop rejected for all positions
    expect(canDropWorkspaceNode(nodes, "a", "a", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a", "after")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a", "inside")).toBe(false);

    // Dropping ancestor onto/into descendant rejected for all positions
    expect(canDropWorkspaceNode(nodes, "a", "a1", "inside")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a1", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a1", "after")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a1x", "inside")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a1x", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "a1x", "after")).toBe(false);

    // Missing or archived nodes rejected
    expect(canDropWorkspaceNode(nodes, "missing", "b", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "a", "missing", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "trashed", "b", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "b", "trashed", "inside")).toBe(false);

    // Valid drops allowed
    expect(canDropWorkspaceNode(nodes, "c", "a", "before")).toBe(true);
    expect(canDropWorkspaceNode(nodes, "a1x", "b", "inside")).toBe(true);
    expect(canDropWorkspaceNode(nodes, "a1", "c", "after")).toBe(true);
  });

  test("buildReorderItemsAfterDrop handles same-parent before/after sibling ordering", () => {
    const nodes = sampleTree();

    const movedBefore = buildReorderItemsAfterDrop(nodes, "c", "a", "before");
    expect(movedBefore).toEqual([
      { id: "c", parent_id: null, sort_order: 0 },
      { id: "a", parent_id: null, sort_order: 1 },
      { id: "b", parent_id: null, sort_order: 2 },
    ]);

    const movedAfter = buildReorderItemsAfterDrop(nodes, "a", "b", "after");
    expect(movedAfter).toEqual([
      { id: "b", parent_id: null, sort_order: 0 },
      { id: "a", parent_id: null, sort_order: 1 },
      { id: "c", parent_id: null, sort_order: 2 },
    ]);
  });

  test("buildReorderItemsAfterDrop handles cross-parent inside and before/after moves with contiguous sort_order", () => {
    const nodes = sampleTree();

    // Move root node B inside A (appended after A1, A2; remaining roots A, C compacted)
    const nested = buildReorderItemsAfterDrop(nodes, "b", "a", "inside");
    expect(nested).toEqual([
      { id: "a1", parent_id: "a", sort_order: 0 },
      { id: "a2", parent_id: "a", sort_order: 1 },
      { id: "b", parent_id: "a", sort_order: 2 },
      { id: "a", parent_id: null, sort_order: 0 },
      { id: "c", parent_id: null, sort_order: 1 },
    ]);

    // Move child A1 out to root before C (source sibling A2 compacted to sort_order 0)
    const promoted = buildReorderItemsAfterDrop(nodes, "a1", "c", "before");
    expect(promoted).toEqual([
      { id: "a", parent_id: null, sort_order: 0 },
      { id: "b", parent_id: null, sort_order: 1 },
      { id: "a1", parent_id: null, sort_order: 2 },
      { id: "c", parent_id: null, sort_order: 3 },
      { id: "a2", parent_id: "a", sort_order: 0 },
    ]);

    // Move A1X after A2 under A
    const reparented = buildReorderItemsAfterDrop(nodes, "a1x", "a2", "after");
    expect(reparented).toEqual([
      { id: "a1", parent_id: "a", sort_order: 0 },
      { id: "a2", parent_id: "a", sort_order: 1 },
      { id: "a1x", parent_id: "a", sort_order: 2 },
    ]);
  });

  test("buildReorderItemsAfterDrop returns null on invalid/cyclic drops and never duplicates ids", () => {
    const nodes = sampleTree();
    expect(buildReorderItemsAfterDrop(nodes, "a", "a", "before")).toBe(null);
    expect(buildReorderItemsAfterDrop(nodes, "a", "a1", "inside")).toBe(null);
    expect(buildReorderItemsAfterDrop(nodes, "a", "a1x", "after")).toBe(null);
    expect(buildReorderItemsAfterDrop(nodes, "missing", "b", "inside")).toBe(null);

    // Re-dropping a child inside its own current parent moves it to end without duplicate ids
    const reorderedInsideSameParent = buildReorderItemsAfterDrop(nodes, "a1", "a", "inside");
    expect(reorderedInsideSameParent).toEqual([
      { id: "a2", parent_id: "a", sort_order: 0 },
      { id: "a1", parent_id: "a", sort_order: 1 },
    ]);
  });
});

describe("W12: Navigation history stack & trash partition", () => {
  test("navigation history supports push, dedupe, back/forward, branch truncation, and immutability", () => {
    const s0 = createNavHistory();
    expect(s0).toEqual({ entries: [], index: -1 });
    expect(canGoBackNav(s0)).toBe(false);
    expect(canGoForwardNav(s0)).toBe(false);
    expect(getCurrentNavNodeId(s0)).toBe(null);

    // Push A -> B -> B (deduped) -> C
    const s1 = pushNavHistory(s0, "a");
    const s2 = pushNavHistory(s1, "b");
    const s2Dup = pushNavHistory(s2, "b");
    expect(s2Dup).toEqual({ entries: ["a", "b"], index: 1 });
    const s3 = pushNavHistory(s2Dup, "c");
    expect(s3).toEqual({ entries: ["a", "b", "c"], index: 2 });
    expect(canGoBackNav(s3)).toBe(true);
    expect(canGoForwardNav(s3)).toBe(false);

    // Back twice -> A
    const back1 = goBackNavHistory(s3);
    expect(back1).toEqual({ entries: ["a", "b", "c"], index: 1 });
    expect(getCurrentNavNodeId(back1)).toBe("b");
    expect(canGoBackNav(back1)).toBe(true);
    expect(canGoForwardNav(back1)).toBe(true);

    const back2 = goBackNavHistory(back1);
    expect(back2).toEqual({ entries: ["a", "b", "c"], index: 0 });
    expect(canGoBackNav(back2)).toBe(false);
    expect(canGoForwardNav(back2)).toBe(true);

    // Going back past start is a safe no-op
    expect(goBackNavHistory(back2)).toEqual(back2);

    // Forward -> B
    const fwd1 = goForwardNavHistory(back2);
    expect(fwd1).toEqual({ entries: ["a", "b", "c"], index: 1 });
    expect(getCurrentNavNodeId(fwd1)).toBe("b");

    // Push D from middle truncates forward branch C
    const branched = pushNavHistory(fwd1, "d");
    expect(branched).toEqual({ entries: ["a", "b", "d"], index: 2 });
    expect(canGoForwardNav(branched)).toBe(false);
    expect(goForwardNavHistory(branched)).toEqual(branched);

    // Original snapshots remained untouched (pure/immutable)
    expect(s3).toEqual({ entries: ["a", "b", "c"], index: 2 });
    expect(back1).toEqual({ entries: ["a", "b", "c"], index: 1 });
  });

  test("pushNavHistory caps entries at 50 and keeps the most recent window", () => {
    expect(WORKSPACE_NAV_HISTORY_MAX_ENTRIES).toBe(50);
    let state = createNavHistory();
    for (let i = 1; i <= 65; i += 1) {
      state = pushNavHistory(state, `node-${i}`);
    }
    expect(state.entries.length).toBe(50);
    expect(state.index).toBe(49);
    expect(state.entries[0]).toBe("node-16");
    expect(state.entries[49]).toBe("node-65");
    expect(getCurrentNavNodeId(state)).toBe("node-65");
  });

  test("partitionWorkspaceTrash splits active vs archived nodes preserving order", () => {
    const items = [
      { id: "n1", archived_at: null },
      { id: "n2", archived_at: "2027-01-01T08:00:00Z" },
      { id: "n3" },
      { id: "n4", archived_at: "   " },
      { id: "n5", archived_at: "2027-01-02T09:30:00Z" },
    ];
    const { active, trashed } = partitionWorkspaceTrash(items);
    expect(active.map((n) => n.id)).toEqual(["n1", "n3", "n4"]);
    expect(trashed.map((n) => n.id)).toEqual(["n2", "n5"]);
  });
});

describe("W12: Workspace keyboard shortcuts & input/IME guards", () => {
  test("defines all 6 workspace shortcuts with expected combos and labels", () => {
    expect(WORKSPACE_SHORTCUTS.map((s) => s.action)).toEqual([
      "duplicate",
      "rename",
      "moveTo",
      "navBack",
      "navForward",
      "findInPage",
    ]);
    expect(WORKSPACE_SHORTCUT_MAP.duplicate.combo).toBe("mod+d");
    expect(WORKSPACE_SHORTCUT_MAP.rename.combo).toBe("mod+shift+r");
    expect(WORKSPACE_SHORTCUT_MAP.moveTo.combo).toBe("mod+shift+p");
    expect(WORKSPACE_SHORTCUT_MAP.navBack.combo).toBe("mod+[");
    expect(WORKSPACE_SHORTCUT_MAP.navForward.combo).toBe("mod+]");
    expect(WORKSPACE_SHORTCUT_MAP.findInPage.combo).toBe("mod+f");
    expect(getWorkspaceShortcutLabel("duplicate").length > 0).toBe(true);
  });

  test("matchWorkspaceShortcut matches all 6 shortcuts and respects input & IME guards", () => {
    expect(matchWorkspaceShortcut({ key: "d", metaKey: true })).toBe("duplicate");
    expect(matchWorkspaceShortcut({ key: "R", metaKey: true, shiftKey: true })).toBe("rename");
    expect(matchWorkspaceShortcut({ key: "p", ctrlKey: true, shiftKey: true })).toBe("moveTo");
    expect(matchWorkspaceShortcut({ key: "[", metaKey: true })).toBe("navBack");
    expect(matchWorkspaceShortcut({ key: "]", metaKey: true })).toBe("navForward");
    expect(matchWorkspaceShortcut({ key: "f", metaKey: true })).toBe("findInPage");

    // Wrong modifiers or missing primary modifier do not match
    expect(matchWorkspaceShortcut({ key: "d" })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "r", metaKey: true })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "d", metaKey: true, shiftKey: true })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "d", metaKey: true, altKey: true })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "d", metaKey: true, ctrlKey: true })).toBe(null);

    // Input focus suppresses tree/editing-conflicting shortcuts, while allowing findInPage (⌘F)
    const inputTarget = { tagName: "INPUT" };
    expect(isEditableEventTarget(inputTarget)).toBe(true);
    expect(isEditableEventTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableEventTarget({ tagName: "DIV" })).toBe(false);

    expect(matchWorkspaceShortcut({ key: "d", metaKey: true, target: inputTarget })).toBe(null);
    expect(
      matchWorkspaceShortcut({ key: "r", metaKey: true, shiftKey: true, isInputFocused: true }),
    ).toBe(null);
    expect(
      matchWorkspaceShortcut({ key: "p", metaKey: true, shiftKey: true }, { isInputFocused: true }),
    ).toBe(null);
    expect(matchWorkspaceShortcut({ key: "[", metaKey: true, target: inputTarget })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "]", metaKey: true, target: inputTarget })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "f", metaKey: true, target: inputTarget })).toBe(
      "findInPage",
    );

    // Active CJK IME composition suppresses ALL shortcuts including findInPage
    expect(isImeComposingEvent({ key: "d", isComposing: true })).toBe(true);
    expect(isImeComposingEvent({ key: "Process" })).toBe(true);
    expect(isImeComposingEvent({ key: "f", keyCode: 229 })).toBe(true);
    expect(matchWorkspaceShortcut({ key: "d", metaKey: true, isComposing: true })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "f", metaKey: true, isComposing: true })).toBe(null);
    expect(matchWorkspaceShortcut({ key: "f", metaKey: true }, { isComposing: true })).toBe(null);
  });

  test("registerWorkspaceShortcuts binds and cleanly unbinds via NSH keymap", () => {
    let dupCount = 0;
    let findCount = 0;
    const unbind = registerWorkspaceShortcuts({
      duplicate: () => {
        dupCount += 1;
      },
      findInPage: () => {
        findCount += 1;
      },
    });
    expect(typeof unbind).toBe("function");
    unbind();
    expect(dupCount).toBe(0);
    expect(findCount).toBe(0);
  });
});

describe("Virtual memory projection nodes, delete flush queue, and 409 registration resolver", () => {
  const memoryProjectionTree = (): WorkspaceNode[] => [
    makeNode("page-1", { parent_id: null, position: 1000, title_cache: "Overview" }),
    makeNode("page-2", { parent_id: null, position: 2000, title_cache: "Roadmap" }),
    makeNode("vm-root", {
      parent_id: null,
      position: 3000,
      node_kind: MEMORY_PROJECTION_FOLDER_KIND,
      target_uri: "fdb://space-1/memory-projection/memory",
      title_cache: "memory",
      icon: "brain",
    }),
    makeNode("vm-hot", {
      parent_id: "vm-root",
      position: 1000,
      node_kind: MEMORY_PROJECTION_FILE_KIND,
      target_uri: "fdb://space-1/memory-projection/memory/MEMORY.md",
      title_cache: "MEMORY.md",
      icon: "file-text",
    }),
    makeNode("vm-topics", {
      parent_id: "vm-root",
      position: 2000,
      node_kind: MEMORY_PROJECTION_FOLDER_KIND,
      target_uri: "fdb://space-1/memory-projection/memory/topics",
      title_cache: "topics",
      icon: "folder",
    }),
    makeNode("vm-topic-1", {
      parent_id: "vm-topics",
      position: 1000,
      node_kind: MEMORY_PROJECTION_FILE_KIND,
      target_uri: "fdb://space-1/memory-projection/memory/topics/decisions/storage.md",
      title_cache: "decisions/storage.md",
      icon: "file-text",
    }),
    makeNode("vm-empty-folder", {
      parent_id: "vm-root",
      position: 3000,
      node_kind: MEMORY_PROJECTION_FOLDER_KIND,
      target_uri: "fdb://space-1/memory-projection/memory/empty",
      title_cache: "empty",
      icon: "folder",
    }),
  ];

  test("identifies virtual memory projection nodes and default icons", () => {
    const nodes = memoryProjectionTree();
    const byId = new Map(nodes.map((n) => [n.id, n]));

    expect(isVirtualMemoryNode(byId.get("page-1"))).toBe(false);
    expect(isVirtualMemoryNode(byId.get("vm-root"))).toBe(true);
    expect(isVirtualMemoryNode(byId.get("vm-hot"))).toBe(true);
    expect(isVirtualMemoryFolderNode(byId.get("vm-root"))).toBe(true);
    expect(isVirtualMemoryFolderNode(byId.get("vm-hot"))).toBe(false);
    expect(isVirtualMemoryFileNode(byId.get("vm-hot"))).toBe(true);
    expect(isVirtualMemoryFileNode(byId.get("vm-root"))).toBe(false);
    expect(isFolderLikeWorkspaceNode(byId.get("vm-root"))).toBe(true);
    expect(isFolderLikeWorkspaceNode(byId.get("vm-hot"))).toBe(false);

    expect(defaultIconNameForWorkspaceKind(MEMORY_PROJECTION_FOLDER_KIND)).toBe("brain");
    expect(defaultIconNameForWorkspaceKind(MEMORY_PROJECTION_FILE_KIND)).toBe("file-text");
  });

  test("parseMemoryProjectionUri and matchMemoryProjectionEntries resolve hot and cold notes", () => {
    const hotTarget = parseMemoryProjectionUri("fdb://space-1/memory-projection/memory/MEMORY.md");
    expect(hotTarget).toEqual({
      spaceId: "space-1",
      relPath: "memory/MEMORY.md",
      kind: "hot_doc",
      topicKey: null,
    });

    const topicTarget = parseMemoryProjectionUri(
      "fdb://space-1/memory-projection/memory/topics/decisions/storage.md",
    );
    expect(topicTarget).toEqual({
      spaceId: "space-1",
      relPath: "memory/topics/decisions/storage.md",
      kind: "topic_note",
      topicKey: "decisions/storage",
    });

    const dupTarget = parseMemoryProjectionUri(
      "fdb://space-1/memory-projection/memory/topics/decisions/storage-abcdef12.md",
    );
    const generalTarget = parseMemoryProjectionUri(
      "fdb://space-1/memory-projection/memory/topics/general-99887766.md",
    );
    expect(parseMemoryProjectionUri("fdb://space-1/page/doc-1")).toBe(null);

    const entries: MemoryEntry[] = [
      {
        id: "11111111-2222-3333-4444-555555555555",
        space_id: "space-1",
        category: "decision",
        tier: "hot_index",
        topic_path: "core",
        content: "Use PostgreSQL 17 as single source of truth.",
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "abcdef12-0000-0000-0000-000000000000",
        space_id: "space-1",
        category: "fact",
        tier: "cold_note",
        topic_path: "decisions/storage",
        content: "PG17 portable bundle.",
        updated_at: "2027-01-01T00:00:00Z",
      },
      {
        id: "99887766-0000-0000-0000-000000000000",
        space_id: "space-1",
        category: "fact",
        tier: "cold_note",
        topic_path: "",
        content: "Uncategorized cold note.",
        updated_at: "2027-01-01T00:00:00Z",
      },
    ];

    expect(matchMemoryProjectionEntries(entries, hotTarget).map((e) => e.id)).toEqual([
      "11111111-2222-3333-4444-555555555555",
    ]);
    expect(matchMemoryProjectionEntries(entries, topicTarget).map((e) => e.id)).toEqual([
      "abcdef12-0000-0000-0000-000000000000",
    ]);
    expect(matchMemoryProjectionEntries(entries, dupTarget).map((e) => e.id)).toEqual([
      "abcdef12-0000-0000-0000-000000000000",
    ]);
    expect(matchMemoryProjectionEntries(entries, generalTarget).map((e) => e.id)).toEqual([
      "99887766-0000-0000-0000-000000000000",
    ]);
  });

  test("buildWorkspaceTreeItems expands memory_projection_folder without write placeholders", () => {
    const tree = buildWorkspaceTreeItems(memoryProjectionTree());
    const memRoot = tree.find((item) => item.id === "vm-root");
    expect(memRoot).toBeDefined();
    expect(memRoot?.expandable).toBe(true);
    expect((memRoot?.children ?? []).map((c) => c.id)).toEqual([
      "vm-hot",
      "vm-topics",
      "vm-empty-folder",
    ]);

    const hotItem = memRoot?.children?.find((c) => c.id === "vm-hot");
    expect(hotItem?.expandable).toBeUndefined();
    expect(hotItem?.children).toBeUndefined();

    const emptyVirtualFolder = memRoot?.children?.find((c) => c.id === "vm-empty-folder");
    expect(emptyVirtualFolder?.expandable).toBe(true);
    expect(emptyVirtualFolder?.children).toEqual([]);
    expect(
      (emptyVirtualFolder?.children ?? []).some((c) =>
        c.id.startsWith(WORKSPACE_EMPTY_CHILD_PREFIX),
      ),
    ).toBe(false);
  });

  test("filterWorkspaceNodes preserves virtual memory ancestors and respects plugin disablement", () => {
    const nodes = memoryProjectionTree();

    const matched = filterWorkspaceNodes(nodes, { kindFilter: "all", query: "storage" });
    expect(matched.map((n) => n.id)).toEqual(["vm-root", "vm-topics", "vm-topic-1"]);

    const disabled = filterWorkspaceNodes(nodes, {
      kindFilter: "all",
      disabledPlugins: new Set(["core.workspace"]),
    });
    expect(disabled).toEqual([]);
  });

  test("read-only drop, move destination, and sibling reorder guards block virtual memory nodes", () => {
    const nodes = memoryProjectionTree();

    // Move destinations never include virtual memory folders or files
    const destinations = buildFlatMoveDestinations(nodes, "page-1");
    expect(destinations.map((d) => d.node.id)).toEqual(["page-2"]);

    // Virtual memory nodes cannot be dragged or dropped onto in any position
    expect(canDropWorkspaceNode(nodes, "vm-root", "page-1", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "vm-hot", "page-1", "inside")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "page-1", "vm-root", "inside")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "page-1", "vm-root", "before")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "page-1", "vm-root", "after")).toBe(false);
    expect(canDropWorkspaceNode(nodes, "page-1", "vm-hot", "after")).toBe(false);
    expect(computeTreeDropPlan(nodes, "page-1", "vm-root", "inside")).toBe(null);

    // Reordering normal root siblings excludes virtual memory folder from server reorder payload
    const dropItems = buildReorderItemsAfterDrop(nodes, "page-2", "page-1", "before");
    expect(dropItems).toEqual([
      { id: "page-2", parent_id: null, sort_order: 0 },
      { id: "page-1", parent_id: null, sort_order: 1 },
    ]);

    // Sibling move up/down is disabled for virtual memory nodes and excludes them for normal nodes
    expect(getSiblingMoveState(nodes, "vm-root")).toEqual({
      canMoveUp: false,
      canMoveDown: false,
    });
    expect(computeSiblingReorderItems(nodes, "vm-root", "up")).toBe(null);
    expect(getSiblingMoveState(nodes, "page-2")).toEqual({
      canMoveUp: true,
      canMoveDown: false,
    });
    const swapped = computeSiblingReorderItems(nodes, "page-1", "down");
    expect(swapped?.map((i) => i.id)).toEqual(["page-2", "page-1"]);
  });

  test("createPendingDeleteQueue flushes pending deletes exactly once on unmount and honors cancel", () => {
    const queue = createPendingDeleteQueue();
    const committed: string[] = [];

    queue.schedule("n-1", () => committed.push("n-1"), 60_000);
    queue.schedule("n-2", () => committed.push("n-2"), 60_000);
    expect(queue.size()).toBe(2);

    expect(queue.cancel("n-1")).toBe(true);
    expect(queue.cancel("n-1")).toBe(false);
    expect(queue.size()).toBe(1);

    const flushed = queue.flushAll();
    expect(flushed).toBe(1);
    expect(queue.size()).toBe(0);
    expect(committed).toEqual(["n-2"]);

    // Subsequent flush is a safe no-op (no double delete)
    expect(queue.flushAll()).toBe(0);
    expect(committed).toEqual(["n-2"]);
  });

  test("registerOrResolveWorkspaceNode resolves 409 Conflict to real server node and patches parent/icon", async () => {
    const patchCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    const autoNode = makeNode("wn-real-123", {
      parent_id: null,
      target_uri: "fdb://space-1/page/doc-9",
      title_cache: "Untitled Page",
      icon: null,
    });

    const result = await registerOrResolveWorkspaceNode({
      spaceId: "space-1",
      createPayload: {
        parent_id: "wn-parent",
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://space-1/page/doc-9",
        title_cache: "Untitled Page",
        icon: "file-text",
      },
      fallbackNode: makeNode("kb:doc-9", {
        parent_id: "wn-parent",
        target_uri: "fdb://space-1/page/doc-9",
        title_cache: "Untitled Page",
      }),
      usingFallback: false,
      api: {
        createWorkspaceNode: async () => {
          throw Object.assign(new Error("conflict"), { status: 409 });
        },
        listWorkspaceNodes: async () => ({ nodes: [autoNode] }),
        updateWorkspaceNode: async (nodeId, body) => {
          patchCalls.push({ id: nodeId, body: body as Record<string, unknown> });
          return { ...autoNode, ...body };
        },
      },
    });

    expect(result.node.id).toBe("wn-real-123");
    expect(result.node.parent_id).toBe("wn-parent");
    expect(result.node.icon).toBe("file-text");
    expect(result.reloadedNodes?.map((n) => n.id)).toEqual(["wn-real-123"]);
    expect(patchCalls).toEqual([
      {
        id: "wn-real-123",
        body: { parent_id: "wn-parent", icon: "file-text" },
      },
    ]);
  });
});
