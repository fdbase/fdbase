/**
 * Unit & headless UI tests for ZCode-grade Diff Review Overhaul:
 * - Pure unified-diff splitter, path splitter, line stats & source filter helpers
 * - Empty-state zero-chrome purification (no `+0 -0`, no disabled Copy Patch, no `[分栏|统一]` bar)
 * - Source filtering (`all` / `turn` / `unstaged` / `staged` / `untracked`)
 * - Vertical file accordion expand/collapse + lazy staged diff fetch
 * - Lightweight `Commit / Stage` popover stage & commit flow
 */
import { describe, expect, open, test } from "nsh/test";
import {
  countPatchLineStats,
  filterDiffFilesBySource,
  splitFilePath,
  splitUnifiedDiffByFile,
} from "./DiffFileAccordionCard";

describe("DiffFileAccordionCard pure helpers", () => {
  test("splits paths into fileName and muted dirPath", () => {
    expect(splitFilePath("src/views/agent/DiffInspectorPane.tsx")).toEqual({
      fileName: "DiffInspectorPane.tsx",
      dirPath: "src/views/agent",
    });
    expect(splitFilePath("README.md")).toEqual({
      fileName: "README.md",
      dirPath: "",
    });
  });

  test("parses multi-file unified git diff into per-file slices with accurate +A -D stats", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      "-const a = 1;",
      "+const a = 2;",
      "+const b = 3;",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-old()",
      "+new()",
    ].join("\n");

    const map = splitUnifiedDiffByFile(patch);
    expect(map.size).toBe(2);
    expect(map.get("src/a.ts")?.added).toBe(2);
    expect(map.get("src/a.ts")?.deleted).toBe(1);
    expect(map.get("src/b.ts")?.added).toBe(1);
    expect(map.get("src/b.ts")?.deleted).toBe(1);
    expect(countPatchLineStats("+one\n+++ b/x\n-two\n--- a/x")).toEqual({ added: 1, deleted: 1 });
  });

  test("filters diff files by source category including turn checkpoints", () => {
    const entries = [
      { path: "src/app.ts", kind: "modified" as const },
      { path: "src/lib/util.ts", kind: "staged" as const },
      { path: "docs/notes.md", kind: "untracked" as const },
    ];
    const turnSet = new Set(["src/app.ts"]);
    expect(filterDiffFilesBySource(entries, "all", turnSet).length).toBe(3);
    expect(filterDiffFilesBySource(entries, "unstaged", turnSet).map((f) => f.path)).toEqual(["src/app.ts"]);
    expect(filterDiffFilesBySource(entries, "staged", turnSet).map((f) => f.path)).toEqual(["src/lib/util.ts"]);
    expect(filterDiffFilesBySource(entries, "untracked", turnSet).map((f) => f.path)).toEqual(["docs/notes.md"]);
    expect(filterDiffFilesBySource(entries, "turn", turnSet).map((f) => f.path)).toEqual(["src/app.ts"]);
  });
});

describe("DiffInspectorPane 100x overhaul headless UI", () => {
  test("purifies empty states (no directory & clean working tree) with zero dead chrome", async () => {
    const app = await open("./DiffAccordionTestHarness.tsx", {
      width: 1120,
      height: 780,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:diff-accordion-harness");

    // 1. No workspace directory: ONLY ToneEmpty with single CTA, zero +0 -0 / Copy Patch / split-unified bar
    await app.waitFor("id:diff-empty-no-dir");
    expect(app.shows("id:diff-repo-bar")).toBe(false);
    expect(app.shows("id:diff-filter-bar")).toBe(false);
    expect(app.shows("id:diff-copy-patch-btn")).toBe(false);
    expect(app.shows("id:diff-layout-split")).toBe(false);
    expect(app.shows("id:diff-layout-unified")).toBe(false);
    expect(app.shows("id:diff-refresh-btn")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("+0 -0");

    // 2. Clean working tree (repo bound, 0 changes): ONLY ToneEmpty with refresh CTA, zero dead chrome
    await app.press("id:mode-clean");
    await app.waitFor("id:diff-empty-clean");
    expect(app.shows("id:diff-repo-bar")).toBe(false);
    expect(app.shows("id:diff-filter-bar")).toBe(false);
    expect(app.shows("id:diff-copy-patch-btn")).toBe(false);
    expect(app.shows("id:diff-layout-split")).toBe(false);
    expect(app.shows("id:diff-layout-unified")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("+0 -0");
  });

  test("supports source filtering, vertical accordion expand/collapse, and Stage/Commit popover flow", async () => {
    const app = await open("./DiffAccordionTestHarness.tsx", {
      width: 1120,
      height: 780,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:diff-accordion-harness");
    await app.press("id:mode-dirty");

    // Top repo bar & filter bar appear when dirty
    await app.waitFor("id:diff-repo-bar");
    await app.waitFor("id:diff-filter-bar");
    await app.waitFor("id:diff-accordion-list");
    expect(app.texts().join(" ")).toContain("feat/sidepane");
    expect(app.texts().join(" ")).toContain("+4 -1");

    // All 3 files appear in vertical accordion
    expect(app.shows("id:diff-file-accordion-modified-src/app.ts")).toBe(true);
    expect(app.shows("id:diff-file-accordion-staged-src/lib/util.ts")).toBe(true);
    expect(app.shows("id:diff-file-accordion-untracked-docs/notes.md")).toBe(true);

    // Click unstaged file row to expand & collapse inline DiffView
    expect(app.shows("id:diff-file-body-modified-src/app.ts")).toBe(false);
    await app.press("id:diff-file-chip-modified-src/app.ts");
    await app.waitFor("id:diff-file-body-modified-src/app.ts");
    await app.press("id:diff-file-chip-modified-src/app.ts");
    expect(app.shows("id:diff-file-body-modified-src/app.ts")).toBe(false);

    // Filter by "本轮变更" -> shows only src/app.ts
    await app.press("id:diff-filter-turn");
    expect(app.shows("id:diff-file-accordion-modified-src/app.ts")).toBe(true);
    expect(app.shows("id:diff-file-accordion-staged-src/lib/util.ts")).toBe(false);

    // Filter by "已暂存" -> shows staged file and expanding it lazily fetches staged diff
    await app.press("id:diff-filter-staged");
    expect(app.shows("id:diff-file-accordion-staged-src/lib/util.ts")).toBe(true);
    expect(app.shows("id:diff-file-accordion-modified-src/app.ts")).toBe(false);
    await app.press("id:diff-file-chip-staged-src/lib/util.ts");
    await app.waitFor("id:diff-file-body-staged-src/lib/util.ts");
    await app.waitUntil(() => app.texts().includes("log:gitDiff:staged:src/lib/util.ts"));

    // Reset filter to All
    await app.press("id:diff-filter-all");
    expect(app.shows("id:diff-file-accordion-untracked-docs/notes.md")).toBe(true);

    // Open lightweight Commit / Stage popover, stage all, and commit staged changes
    await app.press("id:diff-git-actions-trigger");
    await app.waitFor("id:diff-git-actions-popover");
    await app.waitFor("id:diff-stage-all-btn");
    await app.waitFor("id:diff-unstage-all-btn");
    await app.waitFor("id:diff-discard-all-btn");

    await app.press("id:diff-stage-all-btn");
    await app.waitUntil(() => app.texts().includes("log:stage:all"));

    await app.type("id:diff-commit-input", "feat: polish diff accordion");
    await app.press("id:diff-commit-btn");
    await app.waitUntil(() => app.texts().includes("log:commit:feat: polish diff accordion"));
  });
});
