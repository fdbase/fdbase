/**
 * Behavioral unit & headless UI tests for Notion 1:1 Page Chrome (W2, W3, W6, W7, W13) & Editor Block Handles:
 * - 6 Nano Banana built-in art covers + 8 restrained CSS gradients + light/dark theme hints + custom URL validation
 * - Monochrome linear ToneIcon picker (5 categories, zero Emoji, search/filter, random ToneIconName, remove)
 * - Unified `WorkspacePageChrome` (46px top bar, concise 3-state autosave, `<` `>` nav history, conditional cover overlay,
 *   hover-disclosed Add Icon / Add Cover strip, safe `•••` delete menu, pageWidth & fontSize controls)
 * - ProseMirror top-level block operations & `RichEditor` `contentLayer` block handles
 * - `TableCanvas` shared `WorkspacePageChrome` & Notion Gallery preview headers
 */
import {
  CodeBlockHighlight,
  createRichEditor,
  RichImage,
  RichLink,
  setTextSelection,
  StarterKit,
  TableKit,
  TaskList,
} from "nsh/base";
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { localePreference, setLocalePreference } from "../../lib/i18n";
import { isToneIconName } from "../../ui/ToneIcon";
import { formatChromeSaveStatus, formatChromeTimestamp } from "./chrome/chromeI18n";
import {
  clampCoverPosition,
  COVER_GRADIENT_PRESETS,
  COVER_IMAGE_PRESETS,
  filterCoversByTheme,
  normalizeCustomCoverUrl,
  pickRandomCover,
  resolveCoverSource,
} from "./chrome/coverPresets";
import { ICON_CATALOG } from "./chrome/iconCatalog";
import { parseToneIconName, pickRandomIcon } from "./chrome/IconPickerPopover";
import {
  deleteBlock,
  duplicateBlock,
  findTopLevelBlockAtPos,
  getBlockTurnIntoKind,
  getSessionMarkdown,
  insertBlockBelowWithSlash,
  listTopLevelBlocks,
  moveBlockDown,
  moveBlockUp,
  turnBlockInto,
} from "./editor/editorHelpers";

function createTestSession(markdown = "") {
  return createRichEditor({
    content: markdown,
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

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildChromeTestNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/kb/folders*": jsonResp([
      {
        id: "fld-1",
        space_id: "default",
        parent_id: null,
        name: "产品规划",
        updated_at: "2026-05-01T08:00:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents?space_id=*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        folder_id: "fld-1",
        title: "产品路线图",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "第一段目标说明。\n\n第二段执行计划。\n\n第三段验收标准。",
        size_bytes: 120,
        updated_at: "2026-05-01T10:30:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents/doc-1": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: "fld-1",
      title: "产品路线图",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "第一段目标说明。\n\n第二段执行计划。\n\n第三段验收标准。",
      size_bytes: 120,
      updated_at: "2026-05-01T10:30:00.000Z",
    }),
    "POST */api/v1/kb/documents": jsonResp(
      {
        id: "doc-copy-1",
        space_id: "default",
        folder_id: "fld-1",
        title: "产品路线图 (副本)",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "第一段目标说明。",
        size_bytes: 40,
        updated_at: "2026-05-01T10:35:00.000Z",
      },
      201,
    ),
    "PATCH */api/v1/kb/documents/*": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: "fld-1",
      title: "产品路线图",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "第一段目标说明。",
      size_bytes: 80,
      updated_at: "2026-05-01T10:35:00.000Z",
    }),
    "GET */api/v1/tables?space_id=*": jsonResp([
      {
        id: "tbl-collect",
        space_id: "default",
        slug: "collect",
        name: "收集",
        record_count: 2,
        field_count: 3,
        updated_at: "2026-05-01T09:15:00.000Z",
      },
    ]),
    "GET */api/v1/tables/tbl-collect": jsonResp({
      table: {
        id: "tbl-collect",
        space_id: "default",
        slug: "collect",
        name: "收集",
        record_count: 2,
        field_count: 3,
        updated_at: "2026-05-01T09:15:00.000Z",
      },
      fields: [
        { id: "f-1", key: "title", name: "名称", field_type: "text", width_px: 220 },
        {
          id: "f-2",
          key: "status",
          name: "分类",
          field_type: "select",
          width_px: 130,
          options_json: { options: ["设计", "灵感", "待读"] },
        },
        { id: "f-3", key: "score", name: "评分", field_type: "number", width_px: 100 },
      ],
    }),
    "GET */api/v1/tables/tbl-collect/records*": jsonResp({
      records: [
        {
          id: "rec-1",
          table_id: "tbl-collect",
          data: { title: "Notion 视觉对齐参考", status: "设计", score: 9 },
          body_markdown: "全宽 200px 封面横幅与 46px 极简顶栏细节记录。",
          updated_at: "2026-05-01T09:00:00.000Z",
        },
        {
          id: "rec-2",
          table_id: "tbl-collect",
          data: { title: "无正文卡片预览", status: "灵感", score: 8 },
          body_markdown: "",
          updated_at: "2026-05-01T08:45:00.000Z",
        },
      ],
      total: 2,
    }),
  };
}

describe("Cover presets, monochrome Icon helpers, and 3-state autosave formatting", () => {
  test("registers all 6 Nano Banana covers and 8 restrained gradients with light/dark theme hints", () => {
    expect(COVER_IMAGE_PRESETS.map((p) => p.id)).toEqual([
      "preset:dusk",
      "preset:mist",
      "preset:arch",
      "preset:sage",
      "preset:fjord",
      "preset:silk",
    ]);
    expect(COVER_GRADIENT_PRESETS.length).toBe(8);

    for (const preset of COVER_IMAGE_PRESETS) {
      expect(["light", "dark", "both"]).toContain(preset.themeHint);
      const resolved = resolveCoverSource(preset.id);
      expect(resolved.kind).toBe("preset");
      if (resolved.kind === "preset") {
        expect(resolved.preset.assetPath).toBe(`assets/covers/cover-${preset.slug}.jpg`);
        expect(Boolean(resolved.asset)).toBe(true);
      }
      expect(resolveCoverSource(preset.assetPath).kind).toBe("preset");
    }

    for (const grad of COVER_GRADIENT_PRESETS) {
      expect(["light", "dark", "both"]).toContain(grad.themeHint);
      const resolved = resolveCoverSource(grad.id);
      expect(resolved.kind).toBe("gradient");
      if (resolved.kind === "gradient") {
        expect(resolved.css.startsWith("linear-gradient(")).toBe(true);
      }
    }

    const lightCovers = filterCoversByTheme(COVER_IMAGE_PRESETS, "light");
    const darkCovers = filterCoversByTheme(COVER_IMAGE_PRESETS, "dark");
    expect(lightCovers.length).toBeGreaterThan(0);
    expect(darkCovers.length).toBeGreaterThan(0);
    expect(lightCovers.every((c) => c.themeHint === "light" || c.themeHint === "both")).toBe(true);
    expect(darkCovers.every((c) => c.themeHint === "dark" || c.themeHint === "both")).toBe(true);
  });

  test("normalizes URLs safely, clamps position, picks monochrome ToneIconName, and formats 3-state save copy", () => {
    expect(normalizeCustomCoverUrl("https://cdn.example.com/cover.jpg")).toBe(
      "https://cdn.example.com/cover.jpg",
    );
    expect(normalizeCustomCoverUrl("fdb://default/file/img-42")).toBe("fdb://default/file/img-42");
    expect(resolveCoverSource("fdb://default/file/img-42").kind).toBe("image");
    expect(normalizeCustomCoverUrl("/Users/demo/cover.png")).toBe("file:///Users/demo/cover.png");
    expect(normalizeCustomCoverUrl("http://insecure.example.com/a.jpg")).toBeNull();
    expect(normalizeCustomCoverUrl("data:image/png;base64,abc")).toBeNull();
    expect(normalizeCustomCoverUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeCustomCoverUrl("   ")).toBeNull();

    expect(clampCoverPosition(-0.3)).toBe(0);
    expect(clampCoverPosition(1.8)).toBe(1);
    expect(clampCoverPosition(undefined)).toBe(0.5);
    expect(clampCoverPosition(0.35)).toBe(0.35);

    for (let i = 0; i < 6; i += 1) {
      const next = pickRandomCover("preset:dusk", "gallery");
      expect(next).not.toBe("preset:dusk");
      expect(next.startsWith("preset:")).toBe(true);
    }

    // Monochrome icon catalog & helpers (W2)
    expect(ICON_CATALOG.length).toBe(5);
    for (const cat of ICON_CATALOG) {
      expect(cat.items.length).toBeGreaterThan(0);
      for (const item of cat.items) {
        expect(isToneIconName(item.id)).toBe(true);
      }
    }

    expect(parseToneIconName("brain")).toBe("brain");
    expect(parseToneIconName("tone:brain")).toBe("brain");
    expect(parseToneIconName("icon:brain")).toBe("brain");
    expect(parseToneIconName("icon:invalid-name")).toBeNull();
    expect(parseToneIconName("not-an-icon")).toBeNull();

    for (let i = 0; i < 6; i += 1) {
      const picked = pickRandomIcon("brain");
      expect(picked).not.toBe("brain");
      expect(isToneIconName(picked)).toBe(true);
    }

    // Concise 3-state autosave copy (W7) in both zh-CN and en
    const ts = "2026-05-01T10:30:00.000Z";
    const formattedTs = formatChromeTimestamp(ts);
    expect(formattedTs.length).toBeGreaterThan(0);
    expect(formatChromeTimestamp("not-a-date")).toBe("");
    const prevLocale = localePreference();
    try {
      setLocalePreference("zh-CN", false);
      expect(formatChromeSaveStatus("saving", ts)).toBe("保存中…");
      expect(formatChromeSaveStatus("dirty", ts)).toBe("• 未保存");
      expect(formatChromeSaveStatus("saved", ts)).toBe(`已编辑 ${formattedTs}`);
      expect(formatChromeSaveStatus("saved", null)).toBe("已保存");

      setLocalePreference("en", false);
      expect(formatChromeSaveStatus("saving", ts)).toBe("Saving…");
      expect(formatChromeSaveStatus("dirty", ts)).toBe("• Unsaved");
      expect(formatChromeSaveStatus("saved", ts)).toBe(`Edited ${formattedTs}`);
      expect(formatChromeSaveStatus("saved", null)).toBe("Saved");
    } finally {
      setLocalePreference(prevLocale, false);
    }
  });
});

describe("ProseMirror top-level block side-handle operations", () => {
  test("turns a block into H1/H2/H3/bullet/ordered/task/quote/code/paragraph while preserving text", () => {
    const session = createTestSession("第一块正文\n\n第二块正文");
    try {
      const getFirst = () => listTopLevelBlocks(session.getJSON())[0];
      expect(listTopLevelBlocks(session.getJSON()).length).toBe(2);
      expect(getBlockTurnIntoKind(getFirst())).toBe("paragraph");

      expect(turnBlockInto(session, getFirst(), "h1")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("h1");
      expect(getSessionMarkdown(session)).toContain("# 第一块正文");

      expect(turnBlockInto(session, getFirst(), "h2")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("h2");
      expect(getSessionMarkdown(session)).toContain("## 第一块正文");

      expect(turnBlockInto(session, getFirst(), "h3")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("h3");

      expect(turnBlockInto(session, getFirst(), "bullet")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("bullet");

      expect(turnBlockInto(session, getFirst(), "ordered")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("ordered");

      expect(turnBlockInto(session, getFirst(), "task")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("task");

      expect(turnBlockInto(session, getFirst(), "quote")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("quote");

      expect(turnBlockInto(session, getFirst(), "code")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("code");
      expect(getSessionMarkdown(session)).toContain("第一块正文");

      expect(turnBlockInto(session, getFirst(), "paragraph")).toBe(true);
      expect(getBlockTurnIntoKind(getFirst())).toBe("paragraph");
    } finally {
      session.dispose();
    }
  });

  test("duplicates, moves up/down, deletes, and inserts a new slash block below", () => {
    const session = createTestSession("Alpha\n\nBeta\n\nGamma");
    try {
      let blocks = listTopLevelBlocks(session.getJSON());
      expect(blocks.length).toBe(3);

      expect(moveBlockUp(session, blocks[0])).toBe(false);
      expect(moveBlockDown(session, blocks[2])).toBe(false);

      expect(moveBlockUp(session, blocks[1])).toBe(true);
      expect(getSessionMarkdown(session).indexOf("Beta")).toBeLessThan(
        getSessionMarkdown(session).indexOf("Alpha"),
      );

      blocks = listTopLevelBlocks(session.getJSON());
      expect(moveBlockDown(session, blocks[0])).toBe(true);
      expect(getSessionMarkdown(session).indexOf("Alpha")).toBeLessThan(
        getSessionMarkdown(session).indexOf("Beta"),
      );

      blocks = listTopLevelBlocks(session.getJSON());
      expect(duplicateBlock(session, blocks[0])).toBe(true);
      blocks = listTopLevelBlocks(session.getJSON());
      expect(blocks.length).toBe(4);

      expect(deleteBlock(session, blocks[1])).toBe(true);
      blocks = listTopLevelBlocks(session.getJSON());
      expect(blocks.length).toBe(3);

      const inserted = insertBlockBelowWithSlash(session, blocks[0], true);
      expect(inserted.applied).toBe(true);
      expect(inserted.slashRange).not.toBeNull();
      blocks = listTopLevelBlocks(session.getJSON());
      expect(blocks.length).toBe(4);
      expect(findTopLevelBlockAtPos(session.getJSON(), blocks[1].pos + 1)?.index).toBe(1);

      session.run(setTextSelection(blocks[1].pos + 1));
      expect(findTopLevelBlockAtPos(session.getJSON(), session.selection.anchor ?? 0)?.index).toBe(
        1,
      );
    } finally {
      session.dispose();
    }
  });
});

describe("WorkspacePageChrome & BlockSideHandles headless UI flows", () => {
  test("verifies W2/W3/W6/W7/W13 chrome contract: 3-state save, nav history, width/font toggles, safe delete, conditional cover overlay", async () => {
    const app = await open("./chrome/ChromeTestHarness.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      locale: "zh-Hans-CN",
    });

    await app.waitFor("id:workspace-page-chrome");
    await app.waitFor("id:chrome-top-bar");
    await app.waitFor("id:chrome-header-inset");

    // 1. W7 concise 3-state autosave copy (no verbose concatenation)
    const initialTexts = app.texts();
    expect(initialTexts.some((t) => t.startsWith("已编辑 "))).toBe(true);
    expect(initialTexts.some((t) => t.includes("上次编辑"))).toBe(false);

    await app.press("id:harness-status-saving");
    await app.waitFor("text:保存中…");

    await app.press("id:harness-status-dirty");
    await app.waitFor("text:• 未保存");

    await app.press("id:harness-status-saved");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("已编辑 ")));

    // 2. W13 `<` `>` navigation history controls
    await app.waitFor("id:chrome-nav-history");
    await app.press("id:chrome-nav-back-btn");
    await app.waitUntil(() => app.texts().some((t) => t.includes("nav:doc-a")));
    await app.press("id:chrome-nav-forward-btn");
    await app.waitUntil(() => app.texts().some((t) => t.includes("nav:doc-b")));

    // 3. W3 hover-disclosed Add Icon / Add Cover strip (hidden by default, no quick-random-cover outside)
    expect(app.count("id:chrome-hover-actions")).toBe(0);
    expect(app.count("id:chrome-quick-random-cover-btn")).toBe(0);
    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-cover-btn");
    await app.waitFor("id:chrome-add-icon-btn");

    // 4. Cover picker with light/dark theme filter & Random cover inside picker
    await app.press("id:chrome-add-cover-btn");
    await app.waitFor("id:cover-picker-popover");
    await app.waitFor("id:cover-picker-theme-filter");
    await app.press("id:cover-theme-filter-dark");
    await app.waitFor("id:cover-preset-fjord");
    expect(app.count("id:cover-preset-mist")).toBe(0);
    await app.press("id:cover-preset-fjord");
    await app.waitFor("id:chrome-cover-banner");

    // 5. W6 strict conditional cover action overlay (zero opacity:0.01 invisible toolbar when unhovered)
    await app.hover("id:harness-body-slot");
    await app.waitUntil(() => app.count("id:chrome-cover-actions") === 0);

    await app.hover("id:chrome-cover-banner");
    await app.waitFor("id:chrome-cover-actions");
    await app.press("id:chrome-change-cover-btn");
    await app.waitFor("id:cover-picker-crop-section");
    await app.press("id:cover-picker-random-btn");
    await app.waitFor("id:chrome-cover-banner");

    // 6. W13 reading width toggle, font size selector, version history, and W3 safe delete inside `•••` menu
    expect(app.count("id:chrome-more-delete")).toBe(0);
    await app.press("id:chrome-more-btn");
    await app.waitFor("id:chrome-more-menu");
    await app.waitFor("id:chrome-more-fontsize-group");

    await app.press("id:chrome-more-fontsize-large");
    await app.waitUntil(() => app.texts().some((t) => t.includes("font:large")));

    await app.press("id:chrome-more-full-width");
    await app.waitUntil(() => app.texts().some((t) => t.includes("width:wide")));

    await app.press("id:chrome-more-version-history");
    await app.waitUntil(() => app.texts().some((t) => t.includes("hist:1")));

    // Re-open `•••` menu and trigger safe destructive Delete
    await app.press("id:chrome-more-btn");
    await app.waitFor("id:chrome-more-delete");
    await app.press("id:chrome-more-delete");
    await app.waitUntil(() => app.texts().some((t) => t.includes("del:1")));
  });

  test("switches Nano Banana covers, CSS gradients, repositions, picks monochrome icons, and uses safe `•••` delete on PagesView", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      platform: "macos",
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildChromeTestNetwork(),
    });
    await app.waitFor("id:workspace-page-chrome");
    await app.waitFor("id:chrome-top-bar");
    expect(app.count("id:pages-save-btn")).toBe(0);
    // W3: dangerous top-bar `×` delete button is completely removed
    expect(app.count("id:pages-delete-btn")).toBe(0);
    expect(app.texts().some((t) => t.startsWith("已编辑 "))).toBe(true);

    // 1. Hover header zone -> Add Nano Banana built-in cover (preset:fjord)
    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-cover-btn");
    await app.press("id:chrome-add-cover-btn");
    await app.waitFor("id:cover-picker-popover");
    await app.waitFor("id:cover-preset-fjord");
    await app.press("id:cover-preset-fjord");
    await app.waitFor("id:chrome-cover-banner");
    await app.waitFor("id:chrome-cover-image");

    // 2. Hover cover banner -> Reposition cover (50% -> 35% -> Done)
    await app.hover("id:chrome-cover-banner");
    await app.waitFor("id:chrome-reposition-cover-btn");
    await app.press("id:chrome-reposition-cover-btn");
    await app.waitFor("id:chrome-reposition-bar");
    await app.press("id:chrome-reposition-up-btn");
    await app.waitFor("text:35%");
    await app.press("id:chrome-reposition-done-btn");
    expect(app.count("id:chrome-reposition-bar")).toBe(0);

    // 3. Switch to restrained CSS gradient cover (gradient:sage)
    await app.hover("id:chrome-cover-banner");
    await app.waitFor("id:chrome-change-cover-btn");
    await app.press("id:chrome-change-cover-btn");
    await app.waitFor("id:cover-picker-tab-gradient");
    await app.press("id:cover-picker-tab-gradient");
    await app.waitFor("id:cover-gradient-sage");
    await app.press("id:cover-gradient-sage");
    await app.waitFor("id:chrome-cover-gradient");

    // 4. Remove cover, then apply random cover from inside CoverPickerPopover
    await app.hover("id:chrome-cover-banner");
    await app.waitFor("id:chrome-remove-cover-btn");
    await app.press("id:chrome-remove-cover-btn");
    expect(app.count("id:chrome-cover-banner")).toBe(0);

    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-cover-btn");
    await app.press("id:chrome-add-cover-btn");
    await app.waitFor("id:cover-picker-random-btn");
    await app.press("id:cover-picker-random-btn");
    await app.waitFor("id:chrome-cover-banner");

    // 5. W2 Monochrome linear IconPicker: switch category -> pick `brain` -> remove icon (zero Emoji)
    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-icon-btn");
    await app.press("id:chrome-add-icon-btn");
    await app.waitFor("id:icon-picker-popover");
    await app.waitFor("id:icon-picker-cat-engineering");
    await app.press("id:icon-picker-cat-engineering");
    await app.waitFor("id:icon-picker-mono-brain");
    await app.press("id:icon-picker-mono-brain");
    await app.waitFor("id:chrome-icon-display");

    await app.press("id:chrome-icon-btn");
    await app.waitFor("id:icon-picker-remove-btn");
    await app.press("id:icon-picker-remove-btn");
    expect(app.count("id:chrome-icon-display")).toBe(0);

    // 6. Minimal top bar: Monochrome Pin star toggle & More `•••` menu with safe Delete
    await app.press("id:chrome-pin-btn");

    await app.press("id:chrome-more-btn");
    await app.waitFor("id:chrome-more-menu");
    await app.waitFor("id:chrome-more-duplicate");
    await app.waitFor("id:chrome-more-random-cover");
    // PagesView passes `deleteBtnTestID="pages-delete-btn"`, now safely nested inside `•••` menu
    await app.waitFor("id:pages-delete-btn");
  });

  test("renders editor contentLayer `+` / `⋮⋮` block handles and executes turn-into, move, duplicate, and delete", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      platform: "macos",
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildChromeTestNetwork(),
    });
    await app.waitFor("id:pages-rich-editor");
    await app.waitFor("id:editor-block-handles");
    await app.waitFor("id:editor-block-add-btn");
    await app.waitFor("id:editor-block-menu-btn");

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-menu");
    await app.press("id:block-action-turn-h2");
    await app.waitUntil(() => app.count("id:block-action-menu") === 0);

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-move-down");
    await app.press("id:block-action-move-down");

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-move-up");
    await app.press("id:block-action-move-up");

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-duplicate");
    await app.press("id:block-action-duplicate");

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-delete");
    await app.press("id:block-action-delete");

    await app.press("id:editor-block-add-btn");
    await app.waitFor("id:editor-slash-menu");
    await app.press("id:editor-slash-item-quote");
    expect(app.count("id:editor-slash-menu")).toBe(0);
  });

  test("shares WorkspacePageChrome on TableCanvas with Cover, Monochrome Icon, Pin, single-row View Bar, and Gallery preview cards", async () => {
    const app = await open("./WorkspaceTestHarness.tsx", {
      platform: "macos",
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildChromeTestNetwork(),
    });
    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-view");
    await app.waitFor("id:workspace-page-chrome");
    await app.waitFor("id:tables-breadcrumbs");
    await app.waitFor("id:tables-active-name");
    expect(app.texts()).toContain("收集");

    // Apply Nano Banana cover + Monochrome ToneIcon + Favorite star directly on TableCanvas
    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-cover-btn");
    await app.press("id:chrome-add-cover-btn");
    await app.waitFor("id:cover-preset-dusk");
    await app.press("id:cover-preset-dusk");
    await app.waitFor("id:chrome-cover-banner");

    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-icon-btn");
    await app.press("id:chrome-add-icon-btn");
    await app.waitFor("id:icon-picker-cat-data");
    await app.press("id:icon-picker-cat-data");
    await app.waitFor("id:icon-picker-mono-table-2");
    await app.press("id:icon-picker-mono-table-2");
    await app.waitFor("id:chrome-icon-display");

    await app.press("id:chrome-pin-btn");

    // Switch to Gallery view and verify Notion preview headers on both body & empty cards
    await app.press("id:tables-view-tab-gallery");
    await app.waitFor("id:tables-gallery-view");
    await app.waitFor("id:tables-gallery-preview-rec-1");
    await app.waitFor("id:tables-gallery-preview-rec-2");
    expect(app.texts().some((line) => line.includes("全宽 200px 封面横幅"))).toBe(true);
  });

  test("syncs WorkspacePageChrome cover/monochrome-icon/pin directly to left workspace tree + PG17 and persists Table Saved Views", async () => {
    const patchCalls: { url: string; body: Record<string, unknown> }[] = [];
    const savedViewsCalls: { url: string; body: { views?: unknown[] } }[] = [];

    const workspaceNodes = [
      {
        id: "wn-page-1",
        org_id: "org-1",
        space_id: "default",
        parent_id: null,
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/doc-1",
        title_cache: "产品路线图",
        icon: null as string | null,
        cover_url: null as string | null,
        cover_position: 0.5,
        is_pinned: false,
        updated_at: "2026-05-01T10:30:00.000Z",
      },
      {
        id: "wn-tbl-1",
        org_id: "org-1",
        space_id: "default",
        parent_id: null,
        position: 2000,
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: "fdb://default/table/tbl-collect",
        title_cache: "收集",
        icon: null as string | null,
        cover_url: null as string | null,
        cover_position: 0.5,
        is_pinned: false,
        updated_at: "2026-05-01T09:15:00.000Z",
      },
    ];

    const app = await open("./WorkspaceTestHarness.tsx", {
      platform: "macos",
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildChromeTestNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": () =>
          jsonResp({ nodes: workspaceNodes }),
        "PATCH */api/v1/workspace/nodes/*": (req) => {
          const id = req.url.split("/").pop()?.split("?")[0] ?? "";
          const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
          patchCalls.push({ url: req.url, body });
          const target = workspaceNodes.find((n) => n.id === id);
          if (target) {
            if ("icon" in body) target.icon = (body.icon as string | null) ?? null;
            if ("cover_url" in body) target.cover_url = (body.cover_url as string | null) ?? null;
            if (typeof body.cover_position === "number") target.cover_position = body.cover_position;
            if (typeof body.is_pinned === "boolean") target.is_pinned = body.is_pinned;
          }
          return jsonResp(target ?? {});
        },
        "PATCH */api/v1/tables/tbl-collect/views*": (req) => {
          const body = JSON.parse(req.body || "{}") as { views?: unknown[] };
          savedViewsCalls.push({ url: req.url, body });
          return jsonResp({ table_id: "tbl-collect", views: body.views ?? [] });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-view");
    await app.waitFor("id:workspace-page-chrome");

    // 1. Pick cover + monochrome icon + star inside PageEditorCanvas -> syncs instantaneously to tree & PATCH API
    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-cover-btn");
    await app.press("id:chrome-add-cover-btn");
    await app.waitFor("id:cover-preset-sage");
    await app.press("id:cover-preset-sage");
    await app.waitFor("id:chrome-cover-banner");

    await app.hover("id:chrome-header-zone");
    await app.waitFor("id:chrome-add-icon-btn");
    await app.press("id:chrome-add-icon-btn");
    await app.waitFor("id:icon-picker-cat-markers");
    await app.press("id:icon-picker-cat-markers");
    await app.waitFor("id:icon-picker-mono-rocket");
    await app.press("id:icon-picker-mono-rocket");
    await app.waitFor("id:chrome-icon-display");

    await app.press("id:chrome-pin-btn");
    await app.waitFor("id:workspace-favorites-section");
    await app.waitFor("id:workspace-favorite-wn-page-1");

    expect(patchCalls.some((c) => c.body.cover_url === "preset:sage")).toBe(true);
    expect(patchCalls.some((c) => c.body.icon === "rocket")).toBe(true);
    expect(patchCalls.some((c) => c.body.is_pinned === true)).toBe(true);

    // 2. Switch to Table node -> save a Saved View -> persists via PATCH /api/v1/tables/{id}/views
    await app.press("id:workspace-node-wn-tbl-1");
    await app.waitFor("id:tables-view");
    await app.press("id:tables-save-view-btn");
    await app.waitFor("id:tables-save-view-name-input");
    await app.type("id:tables-save-view-name-input", "高分收集");
    await app.press("id:tables-confirm-save-view");
    await app.waitUntil(() => savedViewsCalls.length > 0);
    expect(Array.isArray(savedViewsCalls[0]?.body.views)).toBe(true);
    expect((savedViewsCalls[0]?.body.views?.length ?? 0) >= 1).toBe(true);
  });
});
