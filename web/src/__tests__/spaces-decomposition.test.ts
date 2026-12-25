import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  type KBTreeNodeLike,
  flattenVisibleTree,
  getAncestorPaths,
  getRenameSelectionEnd,
  isDescendantOrSamePath,
  resolveEntryFileStatus,
  resolveEntryFolderVariant,
  sortKBEntries,
  validateEntryName,
} from "../components/spaces/kb-tree-utils.ts";
import {
  type MinimalTreeRow,
  canDropInternalPaths,
  computeQuotaUsage,
  computeRangeSelection,
  computeToggleSelection,
  deriveEffectivePinnedEntries,
  findTypeaheadMatchIndex,
  resolveActiveTargetDir,
  resolveCloudProviderLogoKey,
  resolveGitProviderLogoKey,
  resolveTreeKeyboardNavigation,
  sortGitTreeEntries,
} from "../components/spaces/spaces-tree-helpers.ts";
import {
  DEFAULT_UPLOAD_PART_SIZE,
  buildCreateTargetPath,
  buildSyntheticFileInfo,
  computeUploadChunkPlan,
  entryToFileEntry,
  extractActivePreviewRelPath,
  formatVersionTimelineDetail,
  normalizeInitialPanel,
  normalizeRelativePath,
  parsePersistedTreePrefs,
  parseSpaceCollabFileUri,
  planMoveEntries,
  resolveEffectiveRightPanel,
  resolveMobileDetailTitle,
  resolveRenameTargetPath,
  selectDefaultProjectForMount,
  storageKeyForSpace,
} from "../components/spaces/spaces-view-helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

function makeNode(overrides: Partial<KBTreeNodeLike> & { rel_path: string }): KBTreeNodeLike {
  const isDir = overrides.is_dir ?? overrides.kind === "folder";
  return {
    name: overrides.name ?? overrides.rel_path.split("/").pop() ?? overrides.rel_path,
    kind: isDir ? "folder" : "file",
    is_dir: isDir,
    size_bytes: overrides.size_bytes ?? 0,
    mime_type: overrides.mime_type ?? "",
    updated_at: overrides.updated_at ?? "",
    ...overrides,
  };
}

describe("SpacesView pure helpers (spaces-view-helpers.ts)", () => {
  it("builds space storage keys and sanitizes persisted tree preferences safely", () => {
    assert.equal(storageKeyForSpace("sales"), "fdbase-kb-tree:sales");

    assert.deepEqual(parsePersistedTreePrefs(null), {
      expanded: [],
      sortBy: "name",
      compactFolders: false,
    });
    assert.deepEqual(parsePersistedTreePrefs("{not-valid-json"), {
      expanded: [],
      sortBy: "name",
      compactFolders: false,
    });
    assert.deepEqual(
      parsePersistedTreePrefs(
        JSON.stringify({
          expanded: ["docs", "", 42, "specs/2026"],
          sortBy: "updated",
          compactFolders: 1,
        }),
      ),
      {
        expanded: ["docs", "specs/2026"],
        sortBy: "updated",
        compactFolders: true,
      },
    );
    assert.equal(parsePersistedTreePrefs(JSON.stringify({ sortBy: "size" })).sortBy, "size");
    assert.equal(parsePersistedTreePrefs(JSON.stringify({ sortBy: "unknown" })).sortBy, "name");
  });

  it("normalizes initial tab, gates right panel by capabilities, and formats mobile detail titles", () => {
    assert.equal(normalizeInitialPanel("git"), "git");
    assert.equal(normalizeInitialPanel("cloud"), "cloud");
    assert.equal(normalizeInitialPanel("files"), "preview");
    assert.equal(normalizeInitialPanel("other"), null);
    assert.equal(normalizeInitialPanel(null), null);

    assert.equal(
      resolveEffectiveRightPanel("git", { gitEnabled: false, cloudEnabled: true }),
      "preview",
    );
    assert.equal(
      resolveEffectiveRightPanel("git", { gitEnabled: true, cloudEnabled: false }),
      "git",
    );
    assert.equal(
      resolveEffectiveRightPanel("cloud", { gitEnabled: true, cloudEnabled: false }),
      "preview",
    );
    assert.equal(
      resolveEffectiveRightPanel("cloud", { gitEnabled: false, cloudEnabled: true }),
      "cloud",
    );
    assert.equal(
      resolveEffectiveRightPanel("preview", { gitEnabled: false, cloudEnabled: false }),
      "preview",
    );

    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "git",
        activeFilePath: "docs/a.md",
        activeGitKey: null,
        isZh: true,
      }),
      "外部同步来源",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "git",
        activeFilePath: null,
        activeGitKey: null,
        isZh: false,
      }),
      "External Sync Sources",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "cloud",
        activeFilePath: null,
        activeGitKey: null,
        isZh: false,
      }),
      "Cloud Drives",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "preview",
        activeFilePath: "contracts/q4/offer.pdf",
        activeGitKey: null,
        isZh: false,
      }),
      "offer.pdf",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "preview",
        activeFilePath: null,
        activeGitKey: "repo-1:src/main.go",
        isZh: false,
      }),
      "main.go",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "preview",
        activeFilePath: null,
        activeGitKey: null,
        isZh: true,
      }),
      "知识馆首页",
    );
  });

  it("converts tree nodes, extracts active preview paths, and builds synthetic deep-link info", () => {
    const dirNode = makeNode({
      rel_path: "docs",
      name: "docs",
      kind: "folder",
      is_dir: false,
      size_bytes: 0,
    });
    assert.equal(entryToFileEntry(dirNode).is_dir, true);

    assert.equal(extractActivePreviewRelPath(null), null);
    assert.equal(extractActivePreviewRelPath({ kind: "git-blob" }), null);
    assert.equal(
      extractActivePreviewRelPath({ kind: "text", file: { rel_path: "notes/plan.md" } }),
      "notes/plan.md",
    );
    assert.equal(
      extractActivePreviewRelPath({ kind: "pdf", entry: { rel_path: "docs/spec.pdf" } }),
      "docs/spec.pdf",
    );

    assert.equal(normalizeRelativePath("/a/b/c/"), "a/b/c");
    assert.equal(buildSyntheticFileInfo("///"), null);

    const sheetInfo = buildSyntheticFileInfo("/finance/Q4.xlsx");
    assert.deepEqual(sheetInfo, {
      normalized: "finance/Q4.xlsx",
      parentDir: "finance",
      fileName: "Q4.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    const mdInfo = buildSyntheticFileInfo("README.md");
    assert.deepEqual(mdInfo, {
      normalized: "README.md",
      parentDir: "",
      fileName: "README.md",
      mimeType: "",
    });
  });

  it("plans folder/doc creation, single rename, and cycle-safe batch moves", () => {
    assert.equal(buildCreateTargetPath("folder", "", "   "), null);
    assert.equal(buildCreateTargetPath("file", "docs", "///"), null);

    assert.deepEqual(buildCreateTargetPath("folder", "/docs/2026/", "q4"), {
      trimmed: "q4",
      baseDir: "docs/2026",
      finalPath: "docs/2026/q4",
      toastName: "q4",
    });
    assert.deepEqual(buildCreateTargetPath("file", "docs", "Roadmap"), {
      trimmed: "Roadmap",
      baseDir: "docs",
      finalPath: "docs/Roadmap.md",
      toastName: "Roadmap.md",
      initialContent: "# Roadmap\n\n",
    });
    assert.deepEqual(buildCreateTargetPath("file", "", "schema.json"), {
      trimmed: "schema.json",
      baseDir: "",
      finalPath: "schema.json",
      toastName: "schema.json",
      initialContent: "# schema.json\n\n",
    });

    assert.equal(resolveRenameTargetPath("docs/old.md", "new.md"), "docs/new.md");
    assert.equal(resolveRenameTargetPath("root.md", "renamed.md"), "renamed.md");

    const movePlan = planMoveEntries(
      ["docs", "notes/a.md", "archive/b.md", "archive/already-there.md"],
      "/docs/sub/",
    );
    assert.equal(movePlan.cleanDir, "docs/sub");
    // "docs" is an ancestor of "docs/sub" so it must be filtered out
    assert.deepEqual(movePlan.validPaths, [
      "notes/a.md",
      "archive/b.md",
      "archive/already-there.md",
    ]);
    assert.deepEqual(movePlan.moves, [
      { from: "notes/a.md", to: "docs/sub/a.md" },
      { from: "archive/b.md", to: "docs/sub/b.md" },
      { from: "archive/already-there.md", to: "docs/sub/already-there.md" },
    ]);

    const sameDirMove = planMoveEntries(["docs/a.md"], "docs");
    assert.deepEqual(sameDirMove.validPaths, ["docs/a.md"]);
    assert.deepEqual(sameDirMove.moves, []);
  });

  it("parses canonical & legacy collab URIs, plans upload chunks, selects mount projects, and formats version details", () => {
    assert.equal(
      parseSpaceCollabFileUri("sales", "fdb://sales/vfs/file/docs/Q4%20Plan.pdf"),
      "docs/Q4 Plan.pdf",
    );
    assert.equal(
      parseSpaceCollabFileUri("sales", "fdb://sales/file/legacy/quote.md"),
      "legacy/quote.md",
    );
    assert.equal(parseSpaceCollabFileUri("sales", "fdb://other/vfs/file/docs/a.md"), null);
    assert.equal(parseSpaceCollabFileUri("sales", "fdb://sales/vfs/file/%E0%A4%A"), "%E0%A4%A");

    const singlePart = computeUploadChunkPlan(0, 0);
    assert.equal(singlePart.partSize, DEFAULT_UPLOAD_PART_SIZE);
    assert.equal(singlePart.totalParts, 1);
    assert.deepEqual(singlePart.ranges, [
      { partIndex: 1, start: 0, end: 0, startPct: 0, donePct: 100 },
    ]);

    const multiPart = computeUploadChunkPlan(12, 5);
    assert.equal(multiPart.partSize, 5);
    assert.equal(multiPart.totalParts, 3);
    assert.deepEqual(multiPart.ranges, [
      { partIndex: 1, start: 0, end: 5, startPct: 0, donePct: 33 },
      { partIndex: 2, start: 5, end: 10, startPct: 33, donePct: 67 },
      { partIndex: 3, start: 10, end: 12, startPct: 67, donePct: 100 },
    ]);

    const activePick = selectDefaultProjectForMount([
      { id: "p1", status: "archived" },
      { id: "p2", status: "active" },
      { id: "p3", status: "active" },
    ]);
    assert.equal(activePick.defaultProjectId, "p2");
    assert.deepEqual(
      activePick.usable.map((p) => p.id),
      ["p2", "p3"],
    );

    const archivedOnly = selectDefaultProjectForMount([{ id: "p1", status: "archived" }]);
    assert.equal(archivedOnly.defaultProjectId, "p1");
    assert.equal(archivedOnly.usable.length, 1);

    assert.equal(formatVersionTimelineDetail("Initial import", 2048), "Initial import · 2.0 KB");
    assert.equal(formatVersionTimelineDetail(undefined, 512), "512 B");
    assert.equal(formatVersionTimelineDetail("Manual save"), "Manual save");
    assert.equal(formatVersionTimelineDetail(), "");
  });
});

describe("SpacesTree pure helpers (spaces-tree-helpers.ts)", () => {
  it("derives pinned entries with MEMORY.md & skills/ auto-promotion and server overrides", () => {
    const rootItems = [
      makeNode({ rel_path: "MEMORY.md", name: "MEMORY.md", size_bytes: 120 }),
      makeNode({ rel_path: "skills", name: "skills", is_dir: true }),
      makeNode({ rel_path: "notes.md", name: "notes.md" }),
    ];
    const serverPinned = [
      makeNode({ rel_path: "MEMORY.md", name: "MEMORY.md", size_bytes: 999, pinned: true }),
      makeNode({ rel_path: "docs/handbook.pdf", name: "handbook.pdf", pinned: true }),
    ];

    const effective = deriveEffectivePinnedEntries(rootItems, serverPinned);
    assert.deepEqual(
      effective.map((e) => e.rel_path),
      ["MEMORY.md", "skills", "docs/handbook.pdf"],
    );
    assert.equal(effective[0].size_bytes, 999);
    assert.equal(effective[1].pinned, true);
  });

  it("sorts Git tree entries (trees before blobs, natural numeric) and resolves cloud/git provider logos", () => {
    const sorted = sortGitTreeEntries([
      { kind: "blob", name: "file10.ts" },
      { kind: "tree", name: "src" },
      { kind: "blob", name: "file2.ts" },
      { kind: "tree", name: "api" },
    ]);
    assert.deepEqual(
      sorted.map((x) => x.name),
      ["api", "src", "file2.ts", "file10.ts"],
    );

    assert.equal(
      resolveCloudProviderLogoKey({ provider: "s3", name: "Cloudflare R2", root_ref: "/" }),
      "r2",
    );
    assert.equal(
      resolveCloudProviderLogoKey({ provider: "s3", name: "AWS Bucket", root_ref: "s3://b" }),
      "s3",
    );
    assert.equal(
      resolveCloudProviderLogoKey({ provider: "feishu_drive", name: "Feishu" }),
      "feishu",
    );
    assert.equal(resolveCloudProviderLogoKey({ provider: "gdrive", name: "Drive" }), "google");
    assert.equal(resolveCloudProviderLogoKey({ provider: "onedrive", name: "OD" }), "azure");
    assert.equal(resolveCloudProviderLogoKey({ provider: "sharepoint", name: "SP" }), "azure");

    assert.equal(
      resolveGitProviderLogoKey({ provider: "self", remote_url: "https://gitlab.acme.io/a/b" }),
      "gitlab",
    );
    assert.equal(
      resolveGitProviderLogoKey({ provider: "gitea", remote_url: "https://git.local/a/b" }),
      "gitea",
    );
    assert.equal(
      resolveGitProviderLogoKey({ provider: "github", remote_url: "https://example.com/a/b" }),
      "github",
    );
    assert.equal(
      resolveGitProviderLogoKey({ provider: "custom", remote_url: "https://github.com/org/repo" }),
      "github",
    );
    assert.equal(
      resolveGitProviderLogoKey({ provider: "custom", remote_url: "https://git.internal/repo" }),
      "gitea",
    );
  });

  it("computes quota thresholds, drop permissions, multi-select ranges, toggles, and active target dir", () => {
    assert.deepEqual(computeQuotaUsage({ used_bytes: 0, limit_bytes: 0 }), {
      percent: 0,
      tone: "accent",
    });
    assert.deepEqual(computeQuotaUsage({ used_bytes: 500, limit_bytes: 1000 }), {
      percent: 50,
      tone: "accent",
    });
    assert.deepEqual(computeQuotaUsage({ used_bytes: 750, limit_bytes: 1000 }), {
      percent: 75,
      tone: "warning",
    });
    assert.deepEqual(computeQuotaUsage({ used_bytes: 950, limit_bytes: 1000 }), {
      percent: 95,
      tone: "danger",
    });
    assert.deepEqual(computeQuotaUsage({ used_bytes: 2000, limit_bytes: 1000 }), {
      percent: 100,
      tone: "danger",
    });

    assert.equal(canDropInternalPaths([], "docs"), false);
    assert.equal(canDropInternalPaths(["docs/a.md"], "docs"), false);
    assert.equal(canDropInternalPaths(["docs"], "docs/sub"), false);
    assert.equal(canDropInternalPaths(["docs/a.md"], "archive"), true);
    assert.equal(canDropInternalPaths(["a.md"], ""), false);
    assert.equal(canDropInternalPaths(["docs/a.md"], ""), true);

    const rows = [
      { relPath: "docs", parentPath: "", isDir: true },
      { relPath: "docs/a.md", parentPath: "docs", isDir: false },
      { relPath: "docs/b.md", parentPath: "docs", isDir: false },
      { relPath: "notes.md", parentPath: "", isDir: false },
    ];
    const ranged = computeRangeSelection(rows, 2, 0, new Set(["notes.md"]));
    assert.deepEqual(Array.from(ranged), ["notes.md", "docs", "docs/a.md", "docs/b.md"]);

    const toggledOn = computeToggleSelection("docs/a.md", new Set(["notes.md"]));
    assert.equal(toggledOn.has("docs/a.md"), true);
    const toggledOff = computeToggleSelection("docs/a.md", toggledOn);
    assert.equal(toggledOff.has("docs/a.md"), false);

    assert.equal(resolveActiveTargetDir(rows, null), "");
    assert.equal(resolveActiveTargetDir(rows, "docs"), "docs");
    assert.equal(resolveActiveTargetDir(rows, "docs/a.md"), "docs");
    assert.equal(resolveActiveTargetDir(rows, "notes.md"), "");
    assert.equal(resolveActiveTargetDir(rows, "missing.md"), "");
  });

  it("resolves complete tree keyboard navigation and typeahead search cleanly", () => {
    const rows: MinimalTreeRow[] = [
      {
        relPath: "docs",
        parentPath: "",
        displayName: "docs",
        depth: 0,
        isDir: true,
        isExpanded: true,
      },
      {
        relPath: "docs/alpha.md",
        parentPath: "docs",
        displayName: "alpha.md",
        depth: 1,
        isDir: false,
        isExpanded: false,
      },
      {
        relPath: "specs",
        parentPath: "",
        displayName: "specs",
        depth: 0,
        isDir: true,
        isExpanded: false,
      },
      {
        relPath: "README.md",
        parentPath: "",
        displayName: "README.md",
        depth: 0,
        isDir: false,
        isExpanded: false,
      },
    ];

    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "a",
        metaKey: true,
        rows,
        focusedPath: "docs",
        selectedCount: 0,
      }),
      { type: "select-all" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: "Escape", rows, focusedPath: "docs", selectedCount: 2 }),
      { type: "clear-selection" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: "Escape", rows, focusedPath: "docs", selectedCount: 0 }),
      { type: "none" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowDown",
        rows,
        focusedPath: "docs",
        selectedCount: 0,
      }),
      { type: "focus", index: 1, relPath: "docs/alpha.md", align: "nearest" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowUp",
        rows,
        focusedPath: "docs/alpha.md",
        selectedCount: 0,
      }),
      { type: "focus", index: 0, relPath: "docs", align: "nearest" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: "End", rows, focusedPath: "docs", selectedCount: 0 }),
      { type: "focus", index: 3, relPath: "README.md", align: "nearest" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "Home",
        rows,
        focusedPath: "README.md",
        selectedCount: 0,
      }),
      { type: "focus", index: 0, relPath: "docs", align: "start" },
    );
    // ArrowRight on expanded dir moves to first child; on collapsed dir expands it
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowRight",
        rows,
        focusedPath: "docs",
        selectedCount: 0,
      }),
      { type: "focus", index: 1, relPath: "docs/alpha.md", align: "nearest" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowRight",
        rows,
        focusedPath: "specs",
        selectedCount: 0,
      }),
      { type: "expand-dir", relPath: "specs" },
    );
    // ArrowLeft on expanded dir collapses it; on child jumps to parent
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowLeft",
        rows,
        focusedPath: "docs",
        selectedCount: 0,
      }),
      { type: "toggle-dir", relPath: "docs" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "ArrowLeft",
        rows,
        focusedPath: "docs/alpha.md",
        selectedCount: 0,
      }),
      { type: "focus", index: 0, relPath: "docs", align: "nearest" },
    );
    // Enter / Space / F2 / Delete / Backspace
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: "Enter", rows, focusedPath: "docs", selectedCount: 0 }),
      { type: "toggle-dir", relPath: "docs" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: " ", rows, focusedPath: "README.md", selectedCount: 0 }),
      { type: "open-file", index: 3, relPath: "README.md" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "F2",
        rows,
        focusedPath: "README.md",
        selectedCount: 0,
      }),
      { type: "start-rename", relPath: "README.md" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "Delete",
        rows,
        focusedPath: "README.md",
        selectedCount: 1,
      }),
      { type: "delete-single", index: 3, relPath: "README.md" },
    );
    assert.deepEqual(
      resolveTreeKeyboardNavigation({
        key: "Backspace",
        rows,
        focusedPath: "README.md",
        selectedCount: 3,
      }),
      { type: "batch-trash" },
    );
    // Typeahead
    assert.deepEqual(
      resolveTreeKeyboardNavigation({ key: "R", rows, focusedPath: "docs", selectedCount: 0 }),
      { type: "typeahead", char: "r" },
    );
    assert.equal(findTypeaheadMatchIndex(rows, "re"), 3);
    assert.equal(findTypeaheadMatchIndex(rows, "alp"), 1);
    assert.equal(findTypeaheadMatchIndex(rows, "zzz"), -1);
  });

  it("integrates kb-tree-utils filtering, sorting, validation, and status helpers cleanly", () => {
    const childrenByParent: Record<string, KBTreeNodeLike[]> = {
      "": [
        makeNode({ rel_path: "docs", is_dir: true }),
        makeNode({ rel_path: "notes.md", size_bytes: 500 }),
      ],
      docs: [makeNode({ rel_path: "docs/quarterly-report.pdf", refinery_status: "indexed" })],
    };

    const filtered = flattenVisibleTree({
      childrenByParent,
      expandedPaths: new Set(),
      filterQuery: "qrp",
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].relPath, "docs/quarterly-report.pdf");
    assert.equal(resolveEntryFileStatus(filtered[0].entry), "indexed");
    assert.equal(resolveEntryFolderVariant(childrenByParent[""][0], true, 1), "open");
    assert.equal(sortKBEntries(childrenByParent[""], "name")[0].rel_path, "docs");
    assert.equal(isDescendantOrSamePath("docs", "docs/quarterly-report.pdf"), true);
    assert.deepEqual(getAncestorPaths("docs/2026/q4/report.pdf"), [
      "docs",
      "docs/2026",
      "docs/2026/q4",
    ]);
    assert.equal(validateEntryName("clean-name.md").valid, true);
    assert.equal(getRenameSelectionEnd("archive.tar.gz", false), 7);
  });
});

describe("Spaces decomposition structural & guardrail invariants", () => {
  it("enforces <= 1,050 LOC cap, zero #hex/catch-all-transition/raw err.message, and preserves SpacesView regression guards", () => {
    const forbiddenTransition = ["transition", "all"].join("-");
    const forbiddenTransitionRe = new RegExp(`\\b${forbiddenTransition}\\b`);
    const tsxFiles = [
      "components/SpacesView.tsx",
      "components/spaces/SpacesTree.tsx",
      "components/spaces/SpacesTreeRow.tsx",
      "components/spaces/SpacesTreeSections.tsx",
      "components/spaces/SpacesRightCanvas.tsx",
      "components/spaces/SpacesActionDialogs.tsx",
      "components/spaces/SpacesDrawers.tsx",
    ];

    for (const rel of tsxFiles) {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      const lines = src.split("\n").length;
      assert.ok(lines <= 1050, `${rel} must be <= 1,050 LOC (got ${lines})`);
      assert.equal(/#[0-9a-f]{3,8}\b/i.test(src), false, `${rel} must have zero #hex literals`);
      assert.equal(
        forbiddenTransitionRe.test(src),
        false,
        `${rel} must have zero ${forbiddenTransition}`,
      );
      assert.equal(
        /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/.test(src),
        false,
        `${rel} must have zero raw err.message passthroughs`,
      );
    }

    const spacesViewSrc = fs.readFileSync(path.join(SRC_DIR, "components/SpacesView.tsx"), "utf8");
    assert.equal(spacesViewSrc.includes("useShellCapabilities"), true);
    assert.equal(spacesViewSrc.includes("[loadedSpaceSlug, refreshTick, space.slug]"), false);
    assert.equal(/CollabDrawer/.test(spacesViewSrc), false);

    const spacesTreeSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/SpacesTree.tsx"),
      "utf8",
    );
    assert.equal(spacesTreeSrc.includes("useShellCapabilities"), true);
  });
});
