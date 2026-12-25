import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import {
  buildFileFdbUri,
  classifyFileKind,
  formatBytes,
  formatHitAnchorUri,
  isMarkdownFile,
  isSpreadsheetFile,
  parseRelPathFromHit,
  resolveHitSourceKind,
  sourceKindLabelKey,
  sourceKindTone,
} from "../components/spaces/space-utils.ts";
import {
  resolveEntryFileStatus,
  resolveEntryFolderVariant,
  type KBTreeNodeLike,
} from "../components/spaces/kb-tree-utils.ts";
import type { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import type { SpaceSummary } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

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

describe("KB / VFS pure helpers characterization (space-utils.ts & kb-tree-utils.ts)", () => {
  it("formats byte sizes, detects spreadsheets/markdown, and classifies all 7 preview media kinds", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");

    assert.equal(isSpreadsheetFile("budget.XLSX"), true);
    assert.equal(isSpreadsheetFile("sheet.xlsm"), true);
    assert.equal(isSpreadsheetFile("data", "application/vnd.ms-excel"), true);
    assert.equal(isSpreadsheetFile("notes.md"), false);

    assert.equal(isMarkdownFile("README.md"), true);
    assert.equal(isMarkdownFile("guide.markdown"), true);
    assert.equal(isMarkdownFile("doc", "text/markdown"), true);

    assert.equal(classifyFileKind("q4.xlsx"), "sheet");
    assert.equal(classifyFileKind("chart.webp"), "image");
    assert.equal(classifyFileKind("photo", "image/jpeg"), "image");
    assert.equal(classifyFileKind("contract.pdf"), "pdf");
    assert.equal(classifyFileKind("call.m4a"), "audio");
    assert.equal(classifyFileKind("demo.mp4"), "video");
    assert.equal(classifyFileKind("spec.docx"), "binary");
    assert.equal(classifyFileKind("archive.tar.gz"), "binary");
    assert.equal(classifyFileKind("opaque.dat", "application/octet-stream"), "binary");
    assert.equal(classifyFileKind("config.json", "application/json"), "text");
    assert.equal(classifyFileKind("notes.md", "text/plain"), "text");
  });

  it("builds canonical fdb:// VFS file URIs and resolves search hit paths, kinds, tones, and line anchors", () => {
    assert.equal(
      buildFileFdbUri("sales", "/docs/Q4 Report.pdf"),
      "fdb://sales/vfs/file/docs/Q4%20Report.pdf",
    );
    assert.equal(buildFileFdbUri("   ", "README.md"), "fdb://org-all/vfs/file/README.md");

    assert.equal(parseRelPathFromHit({ rel_path: "/a/b.md" } as never), "a/b.md");
    assert.equal(parseRelPathFromHit({ path: "/c/d.md" } as never), "c/d.md");
    assert.equal(
      parseRelPathFromHit({ anchor_meta: { rel_path: "/meta/e.md" } } as never),
      "meta/e.md",
    );
    assert.equal(
      parseRelPathFromHit({ source_uri: "fdb://sales/vfs/file/docs/a%20b.pdf#p=2" } as never),
      "docs/a b.pdf",
    );
    assert.equal(parseRelPathFromHit({} as never), null);

    assert.equal(resolveHitSourceKind({ source_kind: "meeting" } as never), "meeting");
    assert.equal(resolveHitSourceKind({ source_provider: "ext:git-kb" } as never), "code");
    assert.equal(
      resolveHitSourceKind({ source_uri: "fdb://sales/projects/issue/1" } as never),
      "issue",
    );
    assert.equal(
      resolveHitSourceKind({ source_uri: "fdb://sales/tables/record/t/r" } as never),
      "table",
    );
    assert.equal(resolveHitSourceKind({ source_provider: "conv" } as never), "chat");
    assert.equal(resolveHitSourceKind({} as never), "file");

    assert.equal(sourceKindLabelKey("code"), "vault.sourceKind.code");
    assert.equal(sourceKindLabelKey("table"), "nav.tables");
    assert.equal(sourceKindTone("meeting"), "ai");
    assert.equal(sourceKindTone("issue"), "warning");
    assert.equal(sourceKindTone("chat"), "success");
    assert.equal(sourceKindTone("file"), "neutral");

    assert.equal(
      formatHitAnchorUri({
        source_uri: "fdb://sales/git/file/main.go",
        anchor_meta: { line_start: 12, line_end: 24 },
      } as never),
      "fdb://sales/git/file/main.go#L12-L24",
    );
    assert.equal(
      formatHitAnchorUri({
        source_uri: "fdb://sales/git/file/main.go",
        anchor_meta: { line_start: 12 },
      } as never),
      "fdb://sales/git/file/main.go#L12",
    );
    assert.equal(
      formatHitAnchorUri({
        source_uri: "fdb://sales/git/file/main.go#L5",
        anchor_meta: { line_start: 12 },
      } as never),
      "fdb://sales/git/file/main.go#L5",
    );
  });

  it("maps every Refinery/Cloud/Locked file status and folder variant accurately", () => {
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.bin", cache_state: "none" })),
      "cloud-uncached",
    );
    assert.equal(resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", locked: true })), "locked");
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "pending" })),
      "pending",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "queued" })),
      "queued",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "parsing" })),
      "parsing",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "partial" })),
      "partial",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "indexed" })),
      "indexed",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "ready" })),
      "indexed",
    );
    assert.equal(
      resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: "failed" })),
      "failed",
    );
    assert.equal(resolveEntryFileStatus(makeNode({ rel_path: "plain.md" })), null);

    // Issue #7: includeRefinery: false suppresses ALL refinery badges while preserving pure VFS / cloud badges
    for (const st of ["pending", "queued", "parsing", "partial", "indexed", "ready", "failed"]) {
      assert.equal(
        resolveEntryFileStatus(makeNode({ rel_path: "a.pdf", refinery_status: st }), {
          includeRefinery: false,
        }),
        null,
        `includeRefinery: false must suppress refinery_status="${st}"`,
      );
    }
    assert.equal(
      resolveEntryFileStatus(
        makeNode({ rel_path: "secret.pdf", locked: true, refinery_status: "failed" }),
        { includeRefinery: false },
      ),
      "locked",
      "includeRefinery: false must preserve pure VFS locked badge",
    );
    assert.equal(
      resolveEntryFileStatus(
        makeNode({ rel_path: "remote.bin", cache_state: "none", refinery_status: "parsing" }),
        { includeRefinery: false },
      ),
      "cloud-uncached",
      "includeRefinery: false must preserve cloud-uncached badge",
    );

    assert.equal(
      resolveEntryFolderVariant(
        makeNode({ rel_path: "repo", is_dir: true, source_type: "git" }),
        false,
      ),
      "git",
    );
    assert.equal(
      resolveEntryFolderVariant(
        makeNode({ rel_path: "drive", is_dir: true, source_type: "cloud" }),
        false,
      ),
      "cloud",
    );
    assert.equal(
      resolveEntryFolderVariant(makeNode({ rel_path: "team", is_dir: true, shared: true }), false),
      "shared",
    );
    assert.equal(
      resolveEntryFolderVariant(makeNode({ rel_path: "docs", is_dir: true }), true),
      "open",
    );
    assert.equal(
      resolveEntryFolderVariant(makeNode({ rel_path: "docs", is_dir: true }), false),
      "closed",
    );
  });
});

describe("Issue #7 TDD Safety Net: KB / VFS vs Refinery API & UI Capability Separation", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("verifies apiKb VFS tree/fallback/batch/pin/git vs Refinery refined/reindex/status/page-image contracts", async () => {
    const { apiKb } = (await vite.ssrLoadModule(
      "/src/lib/api-kb.ts",
    )) as typeof import("../lib/api-kb.ts");

    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.includes("/spaces/legacy/tree")) {
        return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
      }
      if (url.includes("/spaces/legacy/files")) {
        return new Response(
          JSON.stringify({
            space: "legacy",
            path: "",
            items: [
              {
                name: "readme.md",
                rel_path: "readme.md",
                is_dir: false,
                size_bytes: 12,
                mime_type: "text/markdown",
                updated_at: "",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/tree/batch")) {
        return new Response(
          JSON.stringify({
            children_by_path: { "": [{ rel_path: "/docs", kind: "folder" }] },
            pinned: [{ rel_path: "MEMORY.md", kind: "file", pinned: true }],
            quota: { used_bytes: 100, limit_bytes: 1000, trash_count: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/files/refined?")) {
        return new Response(
          JSON.stringify({
            refinery_status: "partial",
            refinery_tier: "tier1_sidecar",
            refinery_engine: "kreuzberg",
            needs_ocr: true,
            markdown: "# Extracted",
            chunks_count: 2,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/refinery/status")) {
        return new Response(
          JSON.stringify({
            space_slug: "sales",
            sidecar_configured: true,
            sidecar_healthy: true,
            counts: { pending: 0, queued: 1, parsing: 0, indexed: 12, partial: 1, failed: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          entries: [{ rel_path: "/a.pdf", kind: "file", refinery_status: "indexed" }],
          accepted: true,
          moved: true,
          succeeded: ["a.pdf"],
          failed: [],
          pinned: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const tree = await apiKb.getTree("sales", "docs");
    assert.equal(tree.entries[0]?.rel_path, "a.pdf");
    assert.equal(tree.entries[0]?.refinery_status, "indexed");

    // Graceful fallback when /tree is unavailable
    const fallbackTree = await apiKb.getTreeWithFallback("legacy", "");
    assert.equal(fallbackTree.entries[0]?.name, "readme.md");
    assert.equal(fallbackTree.quota.used_bytes, 0);

    const batchTree = await apiKb.getTreeBatch("sales", ["", "docs"]);
    assert.equal(batchTree.children_by_path[""]?.[0]?.rel_path, "docs");
    assert.equal(batchTree.pinned[0]?.pinned, true);
    assert.equal(batchTree.quota.trash_count, 2);

    await apiKb.moveEntry("sales", { from_path: "a.md", to_path: "b.md" });
    await apiKb.batchEntries("sales", { action: "reindex", paths: ["a.pdf"] });
    await apiKb.pinEntry("sales", { path: "MEMORY.md", kind: "file", pinned: true });
    await apiKb.getGitTree("repo-1", { ref: "main", path: "src" });

    // Refinery endpoints
    const refined = await apiKb.getRefinedFile("sales", "scan.pdf", "markdown");
    assert.equal(refined.refinery_status, "partial");
    assert.equal(refined.needs_ocr, true);
    assert.equal(refined.markdown, "# Extracted");
    assert.deepEqual(refined.refinery_warnings, []);

    await apiKb.reindexFile("sales", {
      path: "scan.pdf",
      tier: "tier1_sidecar",
      force: true,
      ocr: true,
    });
    const status = await apiKb.getRefineryStatus("sales");
    assert.equal(status.sidecar_healthy, true);
    assert.equal(status.counts.indexed, 12);

    assert.equal(
      apiKb.getPageImageUrl("sales", "docs/scan.pdf", 0),
      "/api/v1/spaces/sales/files/page-image?path=docs%2Fscan.pdf&page=1",
    );
    assert.equal(
      apiKb.getPageImageUrl("sales", "docs/scan.pdf", 3.9),
      "/api/v1/spaces/sales/files/page-image?path=docs%2Fscan.pdf&page=3",
    );
    assert.ok(seenUrls.some((u) => u.includes("/files/reindex")));
  });

  it("renders SpacesFilePreview with Refinery tabs/reindex/OCR diagnostics when ext-refinery is enabled, and degrades cleanly to pure VFS preview when disabled", async () => {
    const [{ I18nProvider }, { SpacesFilePreview }, registryMod] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/spaces/SpacesFilePreview.tsx") as Promise<
        typeof import("../components/spaces/SpacesFilePreview.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();

    const baseProps = {
      spaceSlug: "sales",
      loading: false,
      draftContent: "# Contract\nMargin rules",
      saving: false,
      onChangeDraft: () => {},
      onSaveTextFile: async () => {},
      onLoadSheetPage: async () => {},
      onOpenCollab: () => {},
      onOpenRenameMove: () => {},
      onOpenVersions: () => {},
      onReindexFile: () => {},
      onAskAiAboutFile: () => {},
    };

    const failedPdfPreview = {
      kind: "pdf" as const,
      entry: {
        name: "scanned-contract.pdf",
        rel_path: "contracts/scanned-contract.pdf",
        is_dir: false,
        size_bytes: 120_000,
        mime_type: "application/pdf",
        updated_at: "2026-04-01T00:00:00Z",
      },
      refineryStatus: "failed",
    };

    const renderPreview = (
      preview: typeof baseProps & { preview: Parameters<typeof SpacesFilePreview>[0]["preview"] },
    ) =>
      renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(SpacesFilePreview, preview)),
      );

    try {
      // 1. ext-refinery + ext-rag-pgvector + mod-collab ENABLED
      reg.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "ext-refinery", enabled: true },
          { slug: "ext-rag-pgvector", enabled: true },
          { slug: "mod-collab", enabled: true },
        ],
        slots: [],
      });

      const enabledHtml = renderPreview({ ...baseProps, preview: failedPdfPreview });
      assert.match(enabledHtml, /scanned-contract\.pdf/);
      assert.match(
        enabledHtml,
        /AI 提要|AI Summary/,
        "Refinery enabled must render AI Summary preview tab",
      );
      assert.match(
        enabledHtml,
        /重新解析|Reindex/,
        "Refinery enabled must render Reindex dropdown trigger",
      );
      assert.match(
        enabledHtml,
        /文件内容提取未完成|Retry extraction/,
        "Refinery enabled must show L0 failure notice",
      );
      assert.match(
        enabledHtml,
        /解析与索引技术详情|Parsing &amp; index details/,
        "Refinery enabled must render L2 diagnostics disclosure",
      );

      // 2. ext-refinery DISABLED & rag_pgvector DISABLED & mod-collab DISABLED (pure VFS kernel!)
      reg.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [{ slug: "ext-vfs", enabled: true }],
        slots: [],
      });

      const degradedHtml = renderPreview({ ...baseProps, preview: failedPdfPreview });
      // Core VFS file preview MUST remain fully functional
      assert.match(degradedHtml, /scanned-contract\.pdf/);
      assert.match(
        degradedHtml,
        /\/api\/v1\/spaces\/sales\/download\?path=contracts%2Fscanned-contract\.pdf/,
      );
      // Refinery UI MUST be completely absent even though preview.refineryStatus === "failed"
      assert.equal(
        /AI 提要|AI Summary/.test(degradedHtml),
        false,
        "Disabled refinery must hide AI Summary tab",
      );
      assert.equal(
        /索引片段|Segments/.test(degradedHtml),
        false,
        "Disabled rag must hide Segments entry",
      );
      assert.equal(
        /重新解析|Reindex/.test(degradedHtml),
        false,
        "Disabled refinery must hide Reindex button",
      );
      assert.equal(
        /文件内容提取未完成|Retry extraction/.test(degradedHtml),
        false,
        "Disabled refinery must hide L0 failure notice",
      );
      assert.equal(
        /解析与索引技术详情|Parsing &amp; index details/.test(degradedHtml),
        false,
        "Disabled refinery must hide L2 diagnostics",
      );

      // 3. rag_pgvector ENABLED while ext-refinery DISABLED -> chunks stays in L2 disclosure (not L0 tab), zero Reindex button
      reg.applyUIManifest({
        profile: "workspace",
        capabilities: { fts: true, refinery: false, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "ext-rag-pgvector", enabled: true },
        ],
        slots: [],
      });
      const ragOnlyHtml = renderPreview({ ...baseProps, preview: failedPdfPreview });
      assert.match(
        ragOnlyHtml,
        /data-slot="tone-l2-disclosure"/,
        "RAG-only mode must tuck chunks behind L2 disclosure instead of exposing L0 tab",
      );
      assert.equal(/role="radio"[^>]*>(?:索引片段|Segments)</.test(ragOnlyHtml), false);
      assert.equal(/AI 提要|AI Summary/.test(ragOnlyHtml), false);
      assert.equal(/重新解析|Reindex/.test(ragOnlyHtml), false);

      // 4. Pure VFS preview kinds (text markdown, image, sheet, git-blob) render cleanly with refinery disabled
      reg.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [{ slug: "ext-vfs", enabled: true }],
        slots: [],
      });
      const mdHtml = renderPreview({
        ...baseProps,
        preview: {
          kind: "text",
          file: {
            name: "README.md",
            rel_path: "docs/README.md",
            content: "# Contract\nMargin rules",
            mime_type: "text/markdown",
            size_bytes: 24,
            updated_at: "2026-04-01T00:00:00Z",
          },
        },
      });
      assert.match(mdHtml, /README\.md/);
      assert.match(mdHtml, /Margin rules/);

      const sheetHtml = renderPreview({
        ...baseProps,
        preview: {
          kind: "sheet",
          entry: {
            name: "quotes.xlsx",
            rel_path: "quotes.xlsx",
            is_dir: false,
            size_bytes: 4096,
            mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            updated_at: "2026-04-01T00:00:00Z",
          },
          data: {
            sheets: ["Summary", "Detail"],
            active_sheet: "Summary",
            headers: ["SKU", "Price"],
            rows: [["SKU-1", 120]],
            total_rows: 1,
          },
          offset: 0,
        },
      });
      assert.match(sheetHtml, /quotes\.xlsx/);
      assert.match(sheetHtml, /SKU-1/);
    } finally {
      reg.reset();
    }
  });

  it("gates SpacesTree, SpacesSearchBar, SpacesView, and SettingsOpsTab cleanly when ext-refinery / mod-git-kb / mod-cloud-assets are toggled", async () => {
    const [
      { I18nProvider },
      { SpacesTree },
      { SpacesSearchBar },
      { SpacesView },
      { SettingsOpsTab },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/spaces/SpacesTree.tsx") as Promise<
        typeof import("../components/spaces/SpacesTree.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesSearchBar.tsx") as Promise<
        typeof import("../components/spaces/SpacesSearchBar.tsx")
      >,
      vite.ssrLoadModule("/src/components/SpacesView.tsx") as Promise<
        typeof import("../components/SpacesView.tsx")
      >,
      vite.ssrLoadModule("/src/components/SettingsOpsTab.tsx") as Promise<
        typeof import("../components/SettingsOpsTab.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();

    const space: SpaceSummary = {
      id: "sp-1",
      slug: "sales",
      name: "Sales Vault",
      kind: "department",
      description: "Sales documents",
      mount_path: "/spaces/sales",
      created_at: "2026-01-01T00:00:00Z",
    };

    const treeProps = {
      spaceSlug: "sales",
      childrenByParent: {
        "": [
          {
            name: "scan.pdf",
            rel_path: "scan.pdf",
            kind: "file" as const,
            is_dir: false,
            size_bytes: 4096,
            mime_type: "application/pdf",
            updated_at: "2026-04-01T00:00:00Z",
            refinery_status: "failed",
          },
        ],
      },
      loadingDirs: new Set<string>(),
      expandedPaths: new Set<string>(),
      pinnedEntries: [],
      quota: { used_bytes: 4096, limit_bytes: 1024 * 1024, trash_count: 0 },
      sortBy: "name" as const,
      compactFolders: false,
      activeFilePath: null,
      activeGitKey: null,
      activePanel: "preview" as const,
      gitRepos: [
        {
          id: "g1",
          space_id: "sp-1",
          name: "core-repo",
          remote_url: "https://git/core",
          tracked_refs: ["main"],
        },
      ] as never,
      gitTreeByKey: {},
      loadingGitKeys: new Set<string>(),
      cloudStores: [
        {
          id: "c1",
          space_id: "sp-1",
          name: "GDrive",
          provider: "gdrive",
          role: "primary",
          root_ref: "/",
        },
      ] as never,
      isInitialLoading: false,
      onToggleDir: () => {},
      onExpandDir: () => {},
      onOpenFile: () => {},
      onOpenPinned: () => {},
      onTogglePin: () => {},
      onRenameEntry: async () => true,
      onMoveEntries: async () => {},
      onOpenMoveDialog: () => {},
      onBatchReindex: async () => {},
      onBatchTrash: async () => {},
      onDeleteSingle: () => {},
      onDownloadFile: () => {},
      onCopyUri: () => {},
      onMountToProject: () => {},
      onCreateInDir: () => {},
      onOpenUploadDialog: () => {},
      onUploadFilesToDir: () => {},
      onChangeSortBy: () => {},
      onToggleCompactFolders: () => {},
      onRefresh: () => {},
      onOpenTrash: () => {},
      onOpenCloudPanel: () => {},
      onOpenGitPanel: () => {},
      onToggleGitFolder: () => {},
      onOpenGitBlob: () => {},
    };

    try {
      // Case A: Minimal VFS-only (refinery=false, git=false, cloud=false, projects=false, meetings=false)
      reg.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [{ slug: "ext-vfs", enabled: true }],
        slots: [],
      });

      const minTreeHtml = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(SpacesTree, treeProps)),
      );
      assert.match(minTreeHtml, /scan\.pdf/);
      assert.equal(
        minTreeHtml.includes("core-repo"),
        false,
        "Disabled mod-git-kb must hide Git repositories in tree",
      );
      assert.equal(
        minTreeHtml.includes("GDrive"),
        false,
        "Disabled mod-cloud-assets must hide Cloud stores in tree",
      );

      const minSearchHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SpacesSearchBar, {
            spaceSlug: "sales",
            onOpenFileRelPath: () => {},
          }),
        ),
      );
      assert.ok(minSearchHtml.length > 0);

      const minSpacesHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SpacesView, {
            space,
            onStartAgentInSpace: () => {},
          }),
        ),
      );
      assert.match(minSpacesHtml, /Sales Vault/);

      const minOpsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SettingsOpsTab, {
            auth: {
              user: { id: "u1", username: "admin", display_name: "Admin", role: "owner" },
              org: { id: "o1", name: "Acme", base_currency: "USD" },
            } as never,
            spaces: [space],
          }),
        ),
      );
      assert.equal(
        /Kreuzberg|文档精炼/.test(minOpsHtml),
        false,
        "Disabled refinery must omit Kreuzberg Refinery card from SettingsOpsTab",
      );

      // Case B: Full Enterprise (refinery=true, git=true, cloud=true, projects=true)
      reg.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "ext-refinery", enabled: true },
          { slug: "mod-git-kb", enabled: true },
          { slug: "mod-cloud-assets", enabled: true },
          { slug: "mod-projects", enabled: true },
        ],
        slots: [],
      });

      const entTreeHtml = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(SpacesTree, treeProps)),
      );
      assert.match(entTreeHtml, /scan\.pdf/);
      assert.match(
        entTreeHtml,
        /spaces-tree-git|外部同步来源|External Sync Sources/,
        "Enabled mod-git-kb must render external sync sources section in SpacesTree",
      );
    } finally {
      reg.reset();
    }
  });

  it("enforces Issue #7 Red-Green invariants: explicit refinery disable overrides slots, zero pinned/tree/preview refinery badges, zero /page-image 404s, and zero /refinery HTTP calls", async () => {
    const [
      { I18nProvider },
      { SpacesTree },
      { SpacesFilePreview },
      { SourceBboxViewer, resolveSourcePdfPageImageUrl },
      { SettingsOpsTab },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/spaces/SpacesTree.tsx") as Promise<
        typeof import("../components/spaces/SpacesTree.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesFilePreview.tsx") as Promise<
        typeof import("../components/spaces/SpacesFilePreview.tsx")
      >,
      vite.ssrLoadModule("/src/components/SourceBboxViewer.tsx") as Promise<
        typeof import("../components/SourceBboxViewer.tsx")
      >,
      vite.ssrLoadModule("/src/components/SettingsOpsTab.tsx") as Promise<
        typeof import("../components/SettingsOpsTab.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();

    const forbiddenUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (/\/(refinery|refined|reindex|page-image)\b/.test(url)) {
        forbiddenUrls.push(url);
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // 1. Explicit disable via capabilities.refinery=false OR extensions enabled:false MUST override any registered refinery slots
      reg.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "ext-refinery", enabled: false },
        ],
        slots: [
          {
            id: "preview-parsed",
            slot: "space.previewTab",
            extension: "ext-refinery",
            capability: "refinery",
          },
          {
            id: "ops-refinery",
            slot: "settings.opsSection",
            extension: "ext-refinery",
            capability: "refinery",
          },
        ],
      });
      const disabledSnap = reg.getCapabilitiesSnapshot();
      assert.equal(
        disabledSnap.refineryEnabled,
        false,
        "Explicitly disabled ext-refinery must override slots and set refineryEnabled=false",
      );
      assert.equal(
        disabledSnap.isExtensionEnabled("ext-refinery", ["refinery"]),
        false,
        "isExtensionEnabled('ext-refinery') must return false when disabled",
      );

      // Omitting ext-refinery from workspace extensions list must also report disabled
      reg.applyUIManifest({
        profile: "workspace",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [{ slug: "ext-vfs", enabled: true }],
        slots: [],
      });
      const omittedSnap = reg.getCapabilitiesSnapshot();
      assert.equal(omittedSnap.refineryEnabled, false);
      assert.equal(
        omittedSnap.isExtensionEnabled("ext-refinery", ["refinery"]),
        false,
        "Workspace manifest omitting ext-refinery must report isExtensionEnabled('ext-refinery') === false",
      );

      // 2. SpacesTree with pinned failed file + tree parsing/failed files + locked VFS file
      const treeProps = {
        spaceSlug: "sales",
        childrenByParent: {
          "": [
            {
              name: "scan.pdf",
              rel_path: "scan.pdf",
              kind: "file" as const,
              is_dir: false,
              size_bytes: 4096,
              mime_type: "application/pdf",
              updated_at: "2026-04-01T00:00:00Z",
              refinery_status: "failed",
            },
            {
              name: "parsing.docx",
              rel_path: "parsing.docx",
              kind: "file" as const,
              is_dir: false,
              size_bytes: 2048,
              mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              updated_at: "2026-04-01T00:00:00Z",
              refinery_status: "parsing",
            },
            {
              name: "locked-policy.md",
              rel_path: "locked-policy.md",
              kind: "file" as const,
              is_dir: false,
              size_bytes: 512,
              mime_type: "text/markdown",
              updated_at: "2026-04-01T00:00:00Z",
              locked: true,
            },
          ],
        },
        loadingDirs: new Set<string>(),
        expandedPaths: new Set<string>(),
        pinnedEntries: [
          {
            name: "pinned-contract.pdf",
            rel_path: "pinned-contract.pdf",
            kind: "file" as const,
            is_dir: false,
            size_bytes: 8192,
            mime_type: "application/pdf",
            updated_at: "2026-04-01T00:00:00Z",
            pinned: true,
            refinery_status: "failed",
          },
        ],
        quota: { used_bytes: 14848, limit_bytes: 1024 * 1024, trash_count: 1 },
        sortBy: "name" as const,
        compactFolders: false,
        activeFilePath: null,
        activeGitKey: null,
        activePanel: "preview" as const,
        gitRepos: [] as never,
        gitTreeByKey: {},
        loadingGitKeys: new Set<string>(),
        cloudStores: [] as never,
        isInitialLoading: false,
        onToggleDir: () => {},
        onExpandDir: () => {},
        onOpenFile: () => {},
        onOpenPinned: () => {},
        onTogglePin: () => {},
        onRenameEntry: async () => true,
        onMoveEntries: async () => {},
        onOpenMoveDialog: () => {},
        onBatchReindex: async () => {},
        onBatchTrash: async () => {},
        onDeleteSingle: () => {},
        onDownloadFile: () => {},
        onCopyUri: () => {},
        onMountToProject: () => {},
        onCreateInDir: () => {},
        onOpenUploadDialog: () => {},
        onUploadFilesToDir: () => {},
        onChangeSortBy: () => {},
        onToggleCompactFolders: () => {},
        onRefresh: () => {},
        onOpenTrash: () => {},
        onOpenCloudPanel: () => {},
        onOpenGitPanel: () => {},
        onToggleGitFolder: () => {},
        onOpenGitBlob: () => {},
      };

      const disabledTreeHtml = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(SpacesTree, treeProps)),
      );
      assert.match(disabledTreeHtml, /pinned-contract\.pdf/);
      assert.match(disabledTreeHtml, /scan\.pdf/);
      assert.match(disabledTreeHtml, /parsing\.docx/);
      assert.match(disabledTreeHtml, /locked-policy\.md/);
      assert.equal(
        /data-status="(failed|parsing|queued|pending|partial|indexed)"/.test(disabledTreeHtml),
        false,
        "Disabled ext-refinery must render ZERO refinery status badges in both pinned and tree rows",
      );
      assert.match(
        disabledTreeHtml,
        /data-status="locked"/,
        "Disabled ext-refinery must still preserve pure VFS locked file badge",
      );

      // 3. SpacesFilePreview: zero refinery icon status badges when disabled (even for indexed/failed), rendered when enabled
      const previewBase = {
        spaceSlug: "sales",
        loading: false,
        draftContent: "",
        saving: false,
        onChangeDraft: () => {},
        onSaveTextFile: async () => {},
        onLoadSheetPage: async () => {},
        onOpenCollab: () => {},
        onOpenRenameMove: () => {},
        onOpenVersions: () => {},
        onReindexFile: () => {},
        onAskAiAboutFile: () => {},
      };
      const indexedPdfPreview = {
        kind: "pdf" as const,
        entry: {
          name: "indexed-brochure.pdf",
          rel_path: "brochures/indexed-brochure.pdf",
          is_dir: false,
          size_bytes: 95_000,
          mime_type: "application/pdf",
          updated_at: "2026-04-01T00:00:00Z",
        },
        refineryStatus: "indexed",
      };
      const disabledPreviewHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SpacesFilePreview, { ...previewBase, preview: indexedPdfPreview }),
        ),
      );
      assert.equal(
        disabledPreviewHtml.includes('data-slot="file-status-badge"'),
        false,
        "Disabled ext-refinery must render ZERO refinery status badge on SpacesFilePreview header icon",
      );

      // 4. SourceBboxViewer: disabled ext-refinery MUST NOT emit /files/page-image (zero 404s!) and must fall back cleanly to VFS download PDF iframe
      assert.equal(
        resolveSourcePdfPageImageUrl(false, "sales", "contracts/quote.pdf", true, 2),
        null,
        "Disabled ext-refinery must suppress /files/page-image URL in SourceBboxViewer",
      );
      const bboxTarget = {
        spaceSlug: "sales",
        rowLabel: "Row 1",
        fieldName: "Total",
        cellDisplayValue: "$12,500",
        source: {
          source_uri: "fdb://sales/vfs/file/contracts/quote.pdf",
          rel_path: "contracts/quote.pdf",
          page: 2,
          bbox: [0.1, 0.2, 0.5, 0.3],
          snippet: "Total: $12,500",
        },
        anomalyLevel: "none" as const,
      };
      const disabledBboxHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SourceBboxViewer, {
            open: true,
            target: bboxTarget,
            onClose: () => {},
            onOpenFullFile: () => {},
          }),
        ),
      );
      assert.equal(
        disabledBboxHtml.includes("/files/page-image"),
        false,
        "Disabled ext-refinery must NEVER render /files/page-image URL in SourceBboxViewer",
      );

      // 5. Enable ext-refinery -> full parity across SpacesTree, SpacesFilePreview, SourceBboxViewer, and SettingsOpsTab
      reg.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "ext-refinery", enabled: true },
          { slug: "ext-rag-pgvector", enabled: true },
        ],
        slots: [],
      });
      const enabledSnap = reg.getCapabilitiesSnapshot();
      assert.equal(enabledSnap.refineryEnabled, true);
      assert.equal(enabledSnap.isExtensionEnabled("ext-refinery", ["refinery"]), true);

      const enabledTreeHtml = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(SpacesTree, treeProps)),
      );
      assert.match(
        enabledTreeHtml,
        /data-status="failed"/,
        "Enabled ext-refinery must render failed status badge in SpacesTree",
      );
      assert.match(
        enabledTreeHtml,
        /data-status="parsing"/,
        "Enabled ext-refinery must render parsing status badge in SpacesTree",
      );

      const enabledPreviewHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SpacesFilePreview, { ...previewBase, preview: indexedPdfPreview }),
        ),
      );
      assert.match(
        enabledPreviewHtml,
        /data-slot="file-status-badge"[^>]*data-status="indexed"/,
        "Enabled ext-refinery must render indexed badge on SpacesFilePreview header icon",
      );

      assert.equal(
        resolveSourcePdfPageImageUrl(true, "sales", "contracts/quote.pdf", true, 2),
        "/api/v1/spaces/sales/files/page-image?path=contracts%2Fquote.pdf&page=2",
        "Enabled ext-refinery must resolve /files/page-image URL in SourceBboxViewer",
      );
      assert.equal(
        resolveSourcePdfPageImageUrl(true, "sales", "notes/readme.md", true, 1),
        null,
        "Non-PDF files never request /files/page-image",
      );

      const enabledOpsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(SettingsOpsTab, {
            auth: {
              user: { id: "u1", username: "admin", display_name: "Admin", role: "owner" },
              org: { id: "o1", name: "Acme", base_currency: "USD" },
            } as never,
            spaces: [
              {
                id: "sp-1",
                slug: "sales",
                name: "Sales Vault",
                kind: "department",
                description: "Sales documents",
                mount_path: "/spaces/sales",
                created_at: "2026-01-01T00:00:00Z",
              },
            ],
          }),
        ),
      );
      assert.match(
        enabledOpsHtml,
        /文档解析引擎|Refinery/,
        "Enabled ext-refinery must surface Refinery diagnostics section in SettingsOpsTab",
      );

      assert.deepEqual(
        forbiddenUrls,
        [],
        "Rendering pure VFS views with ext-refinery disabled must fire ZERO /refinery /refined /reindex /page-image requests",
      );
    } finally {
      reg.reset();
    }
  });
});
