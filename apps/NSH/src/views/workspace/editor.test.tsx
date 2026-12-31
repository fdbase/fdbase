/**
 * Behavioral unit & headless UI tests for ADR-0005 Phase 1 NSH Document Editor:
 * - `/` slash command filtering & ProseMirror block/embed insertion
 * - Selection bubble bar format state, link normalization & toggle commands
 * - `[[` WikiLink detection, candidate filtering & completion
 * - Breadcrumbs, outline heading extraction & click-to-scroll jump
 * - One-click instant document creation (zero modal friction) & `PageEditorCanvas` embedding
 */
import {
  CodeBlockHighlight,
  createRichEditor,
  RichImage,
  RichLink,
  setLink,
  setNode,
  setTextSelection,
  StarterKit,
  TableKit,
  TaskList,
  toggleMark,
  unsetLink,
} from "nsh/base";
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import type { KbNode } from "../../lib/types";
import {
  applyWikiLinkCompletion,
  buildNodeBreadcrumbs,
  buildPastedFileMarkdown,
  detectWikiLinkInSession,
  detectWikiLinkInText,
  executeSlashCommand,
  extractFdbEmbeds,
  extractHeadingPositionsFromDoc,
  filterSlashCommands,
  filterWikiLinkCandidates,
  getSessionMarkdown,
  jumpToHeadingPosition,
  normalizeLinkHref,
  normalizeWikiLinksMarkdown,
  parseLocalFileUri,
  readSelectionFormatState,
  shouldShowBubbleMenu,
  SLASH_COMMANDS,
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

function buildEditorNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/kb/folders*": jsonResp([
      {
        id: "fld-root",
        space_id: "default",
        parent_id: null,
        name: "产品研发",
        updated_at: "2026-05-01T08:00:00.000Z",
      },
      {
        id: "fld-sub",
        space_id: "default",
        parent_id: "fld-root",
        name: "桌面端架构",
        updated_at: "2026-05-01T08:30:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents?space_id=*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        folder_id: "fld-sub",
        title: "编辑器规格",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: [
          "# 编辑器规格",
          "",
          "关联文档 [[视觉规范]]。",
          "",
          "## 斜杠命令",
          "",
          "支持纯 Markdown 块插入。",
          "",
          "```fdb-embed",
          "uri: fdb://default/table/tbl-tasks",
          "view: kanban",
          "```",
        ].join("\n"),
        size_bytes: 210,
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      {
        id: "doc-2",
        space_id: "default",
        folder_id: "fld-root",
        title: "视觉规范",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "# 视觉规范\n\n来自 [[编辑器规格]] 的引用。",
        size_bytes: 80,
        updated_at: "2026-05-01T09:00:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents/doc-1": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: "fld-sub",
      title: "编辑器规格",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: [
        "# 编辑器规格",
        "",
        "关联文档 [[视觉规范]]。",
        "",
        "## 斜杠命令",
        "",
        "支持纯 Markdown 块插入。",
        "",
        "```fdb-embed",
        "uri: fdb://default/table/tbl-tasks",
        "view: kanban",
        "```",
      ].join("\n"),
      size_bytes: 210,
      updated_at: "2026-05-01T10:00:00.000Z",
    }),
    "GET */api/v1/kb/documents/doc-2": jsonResp({
      id: "doc-2",
      space_id: "default",
      folder_id: "fld-root",
      title: "视觉规范",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 视觉规范\n\n来自 [[编辑器规格]] 的引用。",
      size_bytes: 80,
      updated_at: "2026-05-01T09:00:00.000Z",
    }),
    "POST */api/v1/kb/documents": jsonResp(
      {
        id: "doc-new-1",
        space_id: "default",
        folder_id: "fld-sub",
        title: "未命名文档",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "",
        size_bytes: 0,
        updated_at: "2026-05-01T11:00:00.000Z",
      },
      201,
    ),
    "PATCH */api/v1/kb/documents/*": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: "fld-sub",
      title: "编辑器规格 v2",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 编辑器规格",
      size_bytes: 40,
      updated_at: "2026-05-01T11:05:00.000Z",
    }),
    "DELETE */api/v1/kb/documents/*": { status: 204, body: "" },
  };
}

describe("Slash command filtering and ProseMirror block insertion", () => {
  test("filters slash commands across English ids, Chinese titles, and keywords", () => {
    expect(filterSlashCommands("").length).toBe(SLASH_COMMANDS.length);
    expect(filterSlashCommands("h2")[0]?.id).toBe("h2");
    expect(filterSlashCommands("todo")[0]?.id).toBe("task");
    expect(filterSlashCommands("多维表")[0]?.id).toBe("embed-table");
    expect(filterSlashCommands("table").map((c) => c.id)).toContain("table");
    expect(filterSlashCommands("table").map((c) => c.id)).toContain("embed-table");
    expect(filterSlashCommands("nonexistent-xyz")).toEqual([]);
  });

  test("executes slash commands to insert headings, lists, tasks, quote, code, divider, table, and fdb-embed Markdown", () => {
    const session = createTestSession("/h1");
    try {
      // H1
      expect(executeSlashCommand(session, "h1", { from: 1, to: 4 })).toBe(true);
      session.insertContent("主标题");
      expect(session.getMarkdown()).toContain("# 主标题");

      // H2 & H3
      session.setContent("/h2", "markdown");
      expect(executeSlashCommand(session, "h2", { from: 1, to: 4 })).toBe(true);
      session.insertContent("二级");
      expect(session.getMarkdown()).toContain("## 二级");

      session.setContent("/h3", "markdown");
      expect(executeSlashCommand(session, "h3", { from: 1, to: 4 })).toBe(true);
      session.insertContent("三级");
      expect(session.getMarkdown()).toContain("### 三级");

      // Bullet list
      session.setContent("/ul", "markdown");
      expect(executeSlashCommand(session, "bullet", { from: 1, to: 4 })).toBe(true);
      session.insertContent("条目");
      expect(session.getMarkdown()).toMatch(/^[-*]\s+条目/m);

      // Ordered list
      session.setContent("/ol", "markdown");
      expect(executeSlashCommand(session, "ordered", { from: 1, to: 4 })).toBe(true);
      session.insertContent("步骤一");
      expect(session.getMarkdown()).toMatch(/^1\.\s+步骤一/m);

      // Task list
      session.setContent("/todo", "markdown");
      expect(executeSlashCommand(session, "task", { from: 1, to: 6 })).toBe(true);
      session.insertContent("完成单测");
      expect(session.getMarkdown()).toContain("[ ] 完成单测");

      // Blockquote
      session.setContent("/quote", "markdown");
      expect(executeSlashCommand(session, "quote", { from: 1, to: 7 })).toBe(true);
      session.insertContent("保持克制");
      expect(session.getMarkdown()).toContain("> 保持克制");

      // Code block
      session.setContent("/code", "markdown");
      expect(executeSlashCommand(session, "code", { from: 1, to: 6 })).toBe(true);
      session.insertContent("const ok = true;");
      expect(session.getMarkdown()).toContain("```");
      expect(session.getMarkdown()).toContain("const ok = true;");

      // Horizontal rule
      session.setContent("/hr", "markdown");
      expect(executeSlashCommand(session, "divider", { from: 1, to: 4 })).toBe(true);
      expect(session.getMarkdown()).toMatch(/---|___|\*\*\*/);

      // Table
      session.setContent("/table", "markdown");
      expect(executeSlashCommand(session, "table", { from: 1, to: 7 })).toBe(true);
      expect(session.getJSON().content?.some((n) => n.type === "table")).toBe(true);

      // fdb-embed block
      session.setContent("/embed", "markdown");
      expect(
        executeSlashCommand(session, "embed-table", { from: 1, to: 7 }, { spaceId: "space_prod", tableId: "tbl_01" }),
      ).toBe(true);
      const embedMd = session.getMarkdown();
      expect(embedMd).toContain("```fdb-embed");
      expect(embedMd).toContain("uri: fdb://space_prod/table/tbl_01");
      expect(extractFdbEmbeds(embedMd)).toEqual([
        { uri: "fdb://space_prod/table/tbl_01", view: "grid", filter: undefined },
      ]);
    } finally {
      session.dispose();
    }
  });
});

describe("Selection bubble bar state, formatting commands, and link sanitization", () => {
  test("reflects active marks and heading levels on non-empty selection and hides when empty or inside codeBlock", () => {
    const session = createTestSession("Hello FDBase");
    try {
      // Caret only -> bubble bar stays hidden
      session.run(setTextSelection(3, 3));
      const collapsed = readSelectionFormatState(session);
      expect(collapsed.hasSelection).toBe(false);
      expect(
        shouldShowBubbleMenu(collapsed, { editable: true, composing: false, slashOpen: false, wikiOpen: false }),
      ).toBe(false);

      // Non-empty text selection -> bubble bar shows and reflects toggled marks
      session.run(setTextSelection(1, 6));
      session.run(toggleMark("bold"));
      session.run(toggleMark("italic"));
      session.run(toggleMark("strike"));
      session.run(setLink({ href: "https://fdbase.dev" }));
      session.run(setNode("heading", { level: 2 }));

      const active = readSelectionFormatState(session);
      expect(active.hasSelection).toBe(true);
      expect(active.bold).toBe(true);
      expect(active.italic).toBe(true);
      expect(active.strike).toBe(true);
      expect(active.link).toBe(true);
      expect(active.linkHref).toBe("https://fdbase.dev");
      expect(active.headingLevel).toBe(2);
      expect(
        shouldShowBubbleMenu(active, { editable: true, composing: false, slashOpen: false, wikiOpen: false }),
      ).toBe(true);

      // Unset link, toggle inline code (code mark excludes other inline marks in ProseMirror), turn back to paragraph
      session.run(unsetLink());
      session.run(toggleMark("code"));
      session.run(setNode("paragraph"));
      const codeState = readSelectionFormatState(session);
      expect(codeState.link).toBe(false);
      expect(codeState.code).toBe(true);
      expect(codeState.headingLevel).toBe(0);

      // Suppress inside codeBlock
      session.setContent("```ts\nconst x = 1;\n```", "markdown");
      session.run(setTextSelection(1, 8));
      const inCode = readSelectionFormatState(session);
      expect(inCode.inCodeBlock).toBe(true);
      expect(
        shouldShowBubbleMenu(inCode, { editable: true, composing: false, slashOpen: false, wikiOpen: false }),
      ).toBe(false);
    } finally {
      session.dispose();
    }
  });

  test("sanitizes link hrefs and blocks dangerous protocols", () => {
    expect(normalizeLinkHref("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeLinkHref("https://fdbase.dev")).toBe("https://fdbase.dev");
    expect(normalizeLinkHref("fdb://default/table/tbl-1")).toBe("fdb://default/table/tbl-1");
    expect(normalizeLinkHref("javascript:alert(1)")).toBeNull();
    expect(normalizeLinkHref("data:text/html,boom")).toBeNull();
    expect(normalizeLinkHref("   ")).toBeNull();
  });
});

describe("WikiLink [[ trigger detection, candidate ranking, and completion", () => {
  const sampleNodes: KbNode[] = [
    { id: "f1", space_id: "s1", parent_id: null, title: "规范库", kind: "folder", updated_at: "2026-05-01T00:00:00Z" },
    { id: "p1", space_id: "s1", parent_id: "f1", title: "视觉规范", kind: "page", updated_at: "2026-05-01T00:00:00Z" },
    { id: "p2", space_id: "s1", parent_id: "f1", title: "编辑器规格", kind: "page", updated_at: "2026-05-01T00:00:00Z" },
    { id: "p3", space_id: "s1", parent_id: null, title: "规范评审清单", kind: "page", updated_at: "2026-05-01T00:00:00Z" },
  ];

  test("detects unclosed [[ query before caret and ignores closed brackets", () => {
    expect(detectWikiLinkInText("参考 [[视觉", 8)).toEqual({ from: 4, to: 8, query: "视觉" });
    expect(detectWikiLinkInText("已完成 [[视觉规范]] 下一步", 17)).toBeNull();
    expect(detectWikiLinkInText("普通正文", 4)).toBeNull();
  });

  test("ranks matching space pages, includes folder label, and offers create option when no exact match", () => {
    const candidates = filterWikiLinkCandidates(sampleNodes, "规范", "p2");
    // Prefix match "规范评审清单" ranks ahead of substring match "视觉规范"
    expect(candidates[0]?.title).toBe("规范评审清单");
    expect(candidates[1]?.title).toBe("视觉规范");
    expect(candidates[1]?.folderTitle).toBe("规范库");
    // Non-exact query includes a create option at the end
    expect(candidates[candidates.length - 1]?.isCreateOption).toBe(true);
    expect(candidates[candidates.length - 1]?.title).toBe("规范");

    // Exact match does not duplicate with a create option
    const exact = filterWikiLinkCandidates(sampleNodes, "视觉规范", "p2");
    expect(exact.some((c) => c.isCreateOption)).toBe(false);
  });

  test("completes [[query in a live RichEditorSession and absorbs trailing ]]", () => {
    const session = createTestSession("参考 [[视]]");
    try {
      // Position right after "参考 [[视" (inside paragraph starting at pos 1: len("参考 [[视") = 6 -> caret at 7)
      session.run(setTextSelection(7, 7));
      const detected = detectWikiLinkInSession(session);
      expect(detected).not.toBeNull();
      expect(detected?.query).toBe("视");
      expect(applyWikiLinkCompletion(session, detected!, "视觉规范")).toBe(true);
      const md = getSessionMarkdown(session);
      expect(md).toContain("[[视觉规范]]");
      expect(md).not.toContain("]]]]");
      expect(normalizeWikiLinksMarkdown("```\n\\[\\[in-code\\]\\]\n```\n\\[\\[页面\\]\\]")).toBe(
        "```\n\\[\\[in-code\\]\\]\n```\n[[页面]]",
      );
    } finally {
      session.dispose();
    }
  });
});

describe("Breadcrumbs, outline position extraction, jump-to-heading, and paste helpers", () => {
  test("builds nested folder breadcrumbs safely without infinite loops", () => {
    const nodes: KbNode[] = [
      { id: "f1", space_id: "s1", parent_id: null, title: "产品研发", kind: "folder", updated_at: "" },
      { id: "f2", space_id: "s1", parent_id: "f1", title: "桌面端架构", kind: "folder", updated_at: "" },
      { id: "p1", space_id: "s1", parent_id: "f2", title: "编辑器规格", kind: "page", updated_at: "" },
    ];
    const crumbs = buildNodeBreadcrumbs(nodes, nodes[2], "编辑器实时标题");
    expect(crumbs.map((c) => `${c.kind}:${c.title}`)).toEqual([
      "folder:产品研发",
      "folder:桌面端架构",
      "page:编辑器实时标题",
    ]);
  });

  test("extracts exact ProseMirror heading positions and jumps caret + scroll target", () => {
    const session = createTestSession("# 简介\n\n第一段正文。\n\n## 核心设计\n\n细节说明。\n\n### 性能指标\n");
    try {
      const headings = extractHeadingPositionsFromDoc(session.getJSON());
      expect(headings.map((h) => `${h.level}:${h.text}`)).toEqual([
        "1:简介",
        "2:核心设计",
        "3:性能指标",
      ]);
      expect(headings[0].pos).toBe(0);
      expect(headings[1].pos).toBeGreaterThan(headings[0].pos);
      expect(headings[2].pos).toBeGreaterThan(headings[1].pos);

      let scrolledPos = -1;
      const jumped = jumpToHeadingPosition(session, headings[1].pos, (p) => {
        scrolledPos = p;
      });
      expect(jumped).toBe(true);
      expect(scrolledPos).toBe(headings[1].pos);
      expect(session.selection.anchor).toBe(headings[1].pos + 1);
    } finally {
      session.dispose();
    }
  });

  test("formats pasted image and non-image Markdown and parses local file:// URIs", () => {
    expect(buildPastedFileMarkdown("shot.png", "http://127.0.0.1:8787/api/v1/kb/documents/1/download", "image/png")).toBe(
      "![shot.png](http://127.0.0.1:8787/api/v1/kb/documents/1/download)",
    );
    expect(buildPastedFileMarkdown("spec.pdf", "http://127.0.0.1:8787/api/v1/kb/documents/2/download", "application/pdf")).toBe(
      "[spec.pdf](http://127.0.0.1:8787/api/v1/kb/documents/2/download)",
    );
    expect(parseLocalFileUri("file:///Users/demo/my%20doc.png")).toBe("/Users/demo/my doc.png");
    expect(parseLocalFileUri("https://example.com/a.png")).toBeNull();
  });
});

describe("PagesView & PageEditorCanvas headless UI flows", () => {
  test("creates an untitled document in one click without a blocking dialog and renders nested breadcrumbs", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.waitFor("id:pages-view");
    await app.waitFor("id:pages-breadcrumbs");
    expect(app.texts()).toContain("产品研发");
    expect(app.texts()).toContain("桌面端架构");
    expect(app.texts()).toContain("编辑器规格");

    // One-click instant create: zero modal dialog, immediately creates & opens "未命名文档"
    await app.press("id:pages-new-page-btn");
    await app.waitFor("text:未命名文档");
    expect(app.count("id:pages-create-dialog")).toBe(0);

    // Folder creation still opens folder dialog cleanly
    await app.press("id:pages-new-folder-btn");
    await app.waitFor("id:pages-create-dialog");
  });

  test("embeds PageEditorCanvas with hideSidebar, jumps via outline heading, and fires onOpenEmbedUri / onSelectPageId", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-embedded");
    await app.waitFor("id:page-editor-canvas");
    expect(app.count("id:pages-sidebar")).toBe(0);
    await app.waitFor("id:pages-breadcrumbs");
    expect(app.texts()).toContain("编辑器规格");

    // Open outline drawer -> click heading to jump (closes drawer)
    await app.press("id:pages-outline-btn");
    await app.waitFor("id:pages-outline-heading-1");
    await app.press("id:pages-outline-heading-1");
    expect(app.count("id:pages-outline-heading-1")).toBe(0);

    // Re-open outline drawer -> click embedded fdb:// resource URI -> invokes onOpenEmbedUri
    await app.press("id:pages-outline-btn");
    await app.waitFor("id:pages-embeds-section");
    await app.press("id:pages-embed-fdb://default/table/tbl-tasks");
    await app.waitFor("text:embed:fdb://default/table/tbl-tasks");

    // Re-open outline drawer -> click [[视觉规范]] WikiLink -> invokes onSelectPageId("doc-2")
    await app.press("id:pages-outline-btn");
    await app.waitFor("id:pages-wikilink-视觉规范");
    await app.press("id:pages-wikilink-视觉规范");
    await app.waitFor("text:selected:doc-2");
  });

  test("opens / slash command menu and [[ wikilink popup while typing in RichEditor, and restores deleted doc via Undo toast", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.waitFor("id:pages-view");
    await app.waitFor("id:pages-rich-editor");

    // Instant create a fresh empty doc to type cleanly at position 1
    await app.press("id:pages-new-page-btn");
    await app.waitFor("text:未命名文档");

    // Pressing Enter in title input focuses RichEditor; typing "/embed" opens SlashMenu filtered to embed-table
    await app.submit("id:pages-title-input");
    await app.type("id:pages-rich-editor", "/embed");
    await app.waitFor("id:editor-slash-menu");
    await app.waitFor("id:editor-slash-item-embed-table");
    await app.press("id:editor-slash-item-embed-table");
    expect(app.count("id:editor-slash-menu")).toBe(0);
    await app.waitFor("text:uri: fdb://default/table/table_id\nview: grid");

    // Typing "[[" inside RichEditor opens WikiLinkPopup with space pages
    await app.type("id:pages-rich-editor", "\n[[视觉");
    await app.waitFor("id:editor-wikilink-popup");
    await app.waitFor("id:editor-wikilink-item-doc-2");
    await app.press("id:editor-wikilink-item-doc-2");
    expect(app.count("id:editor-wikilink-popup")).toBe(0);
    expect(app.texts().some((line) => line.includes("[[视觉规范]]"))).toBe(true);

    // Delete current doc and restore via Undo toast
    await app.press("id:pages-delete-btn");
    await app.waitFor("text:撤销");
    await app.press("text:撤销");
    await app.waitFor("text:未命名文档");
  });
});
