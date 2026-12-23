import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveFileKind } from "../components/spaces/file-kind.ts";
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
import { computeVirtualRange } from "../components/spaces/useFixedVirtualList.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

function makeNode(overrides: Partial<KBTreeNodeLike> & { rel_path: string }): KBTreeNodeLike {
  const isDir = overrides.is_dir ?? overrides.kind === "folder";
  const name = overrides.name ?? (overrides.rel_path.split("/").pop() || overrides.rel_path);
  return {
    name,
    kind: isDir ? "folder" : "file",
    is_dir: isDir,
    size_bytes: overrides.size_bytes ?? 0,
    mime_type: overrides.mime_type ?? "",
    updated_at: overrides.updated_at ?? "",
    ...overrides,
  };
}

describe("resolveFileKind & Tone FileTypeIcon invariants", () => {
  it("prioritizes .sqpkg.zip double-extension over .zip archive", () => {
    const sqpkgZip = resolveFileKind("bundles/finance-agent.sqpkg.zip");
    assert.equal(sqpkgZip.kind, "sqpkg");
    assert.equal(sqpkgZip.badgeLabel, "SQP");
    assert.equal(sqpkgZip.accentVar, "var(--tone-accent)");

    const sqpkgRaw = resolveFileKind("plugin.sqpkg");
    assert.equal(sqpkgRaw.kind, "sqpkg");

    const plainZip = resolveFileKind("release.zip");
    assert.equal(plainZip.kind, "archive");
    assert.equal(plainZip.badgeLabel, "ZIP");
  });

  it("highlights MEMORY.md and SKILL.md with --tone-ai accent", () => {
    const memory = resolveFileKind("MEMORY.md");
    assert.equal(memory.kind, "markdown");
    assert.equal(memory.accentVar, "var(--tone-ai)");
    assert.equal(memory.isSpecialDoc, true);

    const skill = resolveFileKind("skills/deploy/SKILL.md");
    assert.equal(skill.kind, "markdown");
    assert.equal(skill.accentVar, "var(--tone-ai)");
    assert.equal(skill.isSpecialDoc, true);

    const normalMd = resolveFileKind("README.md");
    assert.equal(normalMd.kind, "markdown");
    assert.equal(normalMd.accentVar, "var(--tone-ink-secondary)");
  });

  it("maps Dockerfile, Makefile, and .env* to shell kind", () => {
    assert.equal(resolveFileKind("Dockerfile").kind, "shell");
    assert.equal(resolveFileKind("Dockerfile.prod").kind, "shell");
    assert.equal(resolveFileKind("Makefile").kind, "shell");
    assert.equal(resolveFileKind(".env.local").kind, "shell");
    assert.equal(resolveFileKind("scripts/deploy.sh").kind, "shell");
  });

  it("covers all 12+ file kinds plus explicit fdb-table and unknown fallback", () => {
    assert.equal(resolveFileKind("contract.pdf").kind, "pdf");
    assert.equal(resolveFileKind("proposal.docx").kind, "word");
    assert.equal(resolveFileKind("notes.txt").kind, "markdown");
    assert.equal(resolveFileKind("q4-budget.xlsx").kind, "spreadsheet");
    assert.equal(resolveFileKind("metrics.csv").kind, "spreadsheet");
    assert.equal(resolveFileKind("crm", "", "fdb-table").kind, "fdb-table");
    assert.equal(resolveFileKind("pitch.pptx").kind, "presentation");
    assert.equal(resolveFileKind("pitch.pptx").accentVar, "var(--fdb-file-ppt)");
    assert.equal(resolveFileKind("app.tsx").kind, "code");
    assert.equal(resolveFileKind("main.go").kind, "code");
    assert.equal(resolveFileKind("schema.sql").kind, "data-config");
    assert.equal(resolveFileKind("schema.sql").subVariant, "sql");
    assert.equal(resolveFileKind("config.yaml").kind, "data-config");
    assert.equal(resolveFileKind("diagram.png").kind, "image");
    assert.equal(resolveFileKind("standup.m4a").kind, "audio");
    assert.equal(resolveFileKind("demo.mp4").kind, "video");
    assert.equal(resolveFileKind("demo.mp4").accentVar, "var(--fdb-file-video)");
    assert.equal(resolveFileKind("backup.tar.gz").kind, "archive");
    assert.equal(resolveFileKind("backup.tar.gz").badgeLabel, "TAR");
    assert.equal(resolveFileKind("mystery.bin").kind, "unknown");
    assert.equal(resolveFileKind("unnamed", "application/pdf").kind, "pdf");
  });

  it("enforces zero SVG gradients/drop-shadows in FileTypeIcon and presence of custom CSS tokens", () => {
    const iconSrc = fs.readFileSync(path.join(SRC_DIR, "components/ui/file-type-icon.tsx"), "utf8");
    assert.ok(!iconSrc.includes("<linearGradient"), "FileTypeIcon must not use <linearGradient>");
    assert.ok(!iconSrc.includes("<radialGradient"), "FileTypeIcon must not use <radialGradient>");
    assert.ok(!iconSrc.includes("feDropShadow"), "FileTypeIcon must not use feDropShadow");

    const cssSrc = fs.readFileSync(path.join(SRC_DIR, "index.css"), "utf8");
    assert.ok(cssSrc.includes("--fdb-file-ppt:"), "index.css must define --fdb-file-ppt");
    assert.ok(cssSrc.includes("--fdb-file-video:"), "index.css must define --fdb-file-video");
  });
});

describe("flattenVisibleTree, sorting, Compact Folders, and tree helpers", () => {
  it("always sorts folders before files across name, updated, and size modes", () => {
    const items = [
      makeNode({ rel_path: "a.md", size_bytes: 9999, updated_at: "2026-12-20T00:00:00Z" }),
      makeNode({ rel_path: "z-folder", is_dir: true, updated_at: "2026-01-01T00:00:00Z" }),
      makeNode({ rel_path: "b.pdf", size_bytes: 100, updated_at: "2026-12-22T00:00:00Z" }),
      makeNode({ rel_path: "a-folder", is_dir: true, updated_at: "2026-06-01T00:00:00Z" }),
    ];

    for (const sortBy of ["name", "updated", "size"] as const) {
      const sorted = sortKBEntries(items, sortBy);
      assert.equal(sorted[0].is_dir, true);
      assert.equal(sorted[1].is_dir, true);
      assert.equal(sorted[2].is_dir, false);
      assert.equal(sorted[3].is_dir, false);
    }

    assert.deepEqual(
      sortKBEntries(items, "size").map((x) => x.rel_path),
      ["a-folder", "z-folder", "a.md", "b.pdf"],
    );
    assert.deepEqual(
      sortKBEntries(items, "updated").map((x) => x.rel_path),
      ["a-folder", "z-folder", "b.pdf", "a.md"],
    );
  });

  it("flattens nested directories with accurate depth, guideColumns, posInSet, and setSize", () => {
    const childrenByParent: Record<string, KBTreeNodeLike[]> = {
      "": [makeNode({ rel_path: "docs", is_dir: true }), makeNode({ rel_path: "README.md" })],
      docs: [
        makeNode({ rel_path: "docs/2026", is_dir: true }),
        makeNode({ rel_path: "docs/spec.md" }),
      ],
      "docs/2026": [makeNode({ rel_path: "docs/2026/plan.pdf" })],
    };

    const rows = flattenVisibleTree({
      childrenByParent,
      expandedPaths: new Set(["docs", "docs/2026"]),
      sortBy: "name",
      compactFolders: false,
    });

    assert.deepEqual(
      rows.map((r) => ({
        path: r.relPath,
        depth: r.depth,
        guides: r.guideColumns,
        pos: r.posInSet,
        size: r.setSize,
      })),
      [
        { path: "docs", depth: 0, guides: [], pos: 1, size: 2 },
        { path: "docs/2026", depth: 1, guides: [true], pos: 1, size: 2 },
        { path: "docs/2026/plan.pdf", depth: 2, guides: [true, true], pos: 1, size: 1 },
        { path: "docs/spec.md", depth: 1, guides: [true], pos: 2, size: 2 },
        { path: "README.md", depth: 0, guides: [], pos: 2, size: 2 },
      ],
    );
  });

  it("collapses single-child folder chains when compactFolders is enabled", () => {
    const childrenByParent: Record<string, KBTreeNodeLike[]> = {
      "": [makeNode({ rel_path: "src", is_dir: true })],
      src: [makeNode({ rel_path: "src/components", is_dir: true })],
      "src/components": [makeNode({ rel_path: "src/components/spaces", is_dir: true })],
      "src/components/spaces": [makeNode({ rel_path: "src/components/spaces/SpacesTree.tsx" })],
    };

    const rows = flattenVisibleTree({
      childrenByParent,
      expandedPaths: new Set(["src", "src/components", "src/components/spaces"]),
      compactFolders: true,
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0].displayName, "src / components / spaces");
    assert.equal(rows[0].relPath, "src/components/spaces");
    assert.equal(rows[0].depth, 0);
    assert.equal(rows[1].relPath, "src/components/spaces/SpacesTree.tsx");
    assert.equal(rows[1].depth, 1);
  });

  it("validates paths, detects move cycles, computes rename selection & folder/status variants", () => {
    assert.equal(isDescendantOrSamePath("docs", "docs"), true);
    assert.equal(isDescendantOrSamePath("docs", "docs/2026"), true);
    assert.equal(isDescendantOrSamePath("docs", "docs-other"), false);

    assert.equal(validateEntryName("report.pdf").valid, true);
    assert.equal(validateEntryName("a/b").valid, false);
    assert.equal(validateEntryName("..").valid, false);
    assert.equal(validateEntryName("   ").valid, false);

    assert.equal(getRenameSelectionEnd("report.pdf", false), 6);
    assert.equal(getRenameSelectionEnd("agent.sqpkg.zip", false), 5);
    assert.equal(getRenameSelectionEnd("my.folder", true), 9);
    assert.equal(getRenameSelectionEnd(".env", false), 4);

    assert.deepEqual(getAncestorPaths("a/b/c.md"), ["a", "a/b"]);

    assert.equal(
      resolveEntryFolderVariant(makeNode({ rel_path: "skills", is_dir: true }), false),
      "pinned",
    );
    assert.equal(
      resolveEntryFolderVariant(
        makeNode({ rel_path: "empty", is_dir: true, child_count: 0 }),
        false,
      ),
      "empty",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.mp4", cache_state: "none" })),
      "cloud-uncached",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "scan.pdf", refinery_status: "partial" })),
      "partial",
    );
  });
});

describe("useFixedVirtualList index math (computeVirtualRange)", () => {
  it("handles empty and small lists cleanly", () => {
    assert.deepEqual(
      computeVirtualRange({ totalCount: 0, rowHeight: 32, scrollTop: 0, viewportHeight: 320 }),
      { startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 },
    );

    assert.deepEqual(
      computeVirtualRange({
        totalCount: 5,
        rowHeight: 32,
        scrollTop: 0,
        viewportHeight: 320,
        overscan: 8,
      }),
      { startIndex: 0, endIndex: 5, offsetTop: 0, totalHeight: 160 },
    );
  });

  it("computes accurate window and overscan bounds for 10,000+ rows", () => {
    const mid = computeVirtualRange({
      totalCount: 12000,
      rowHeight: 32,
      scrollTop: 32000, // row 1000
      viewportHeight: 320, // 10 visible rows (1000..1010)
      overscan: 8,
    });
    assert.equal(mid.startIndex, 992);
    assert.equal(mid.endIndex, 1018);
    assert.equal(mid.offsetTop, 992 * 32);
    assert.equal(mid.totalHeight, 12000 * 32);

    const bottom = computeVirtualRange({
      totalCount: 12000,
      rowHeight: 32,
      scrollTop: 9999999,
      viewportHeight: 320,
      overscan: 8,
    });
    assert.equal(bottom.endIndex, 12000);
    assert.ok(bottom.startIndex >= 11980 && bottom.startIndex < 12000);
    assert.equal(bottom.totalHeight, 12000 * 32);
  });
});
