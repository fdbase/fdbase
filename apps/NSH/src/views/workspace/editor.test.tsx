/**
 * Behavioral unit & headless UI tests for NSH Document Editor & Workspace Polish (W2, W4, W8, W14–W18, W25–W27):
 * - `/` slash command filtering & ProseMirror block/callout/toggle/math/mermaid/embed insertion
 * - Pure parsers for `fdb-embed`, Mermaid, LaTeX math, callouts, toggles, image directives & line diff
 * - Selection bubble bar format state, link normalization & W27 Ask AI streaming diff actions
 * - `[[` WikiLink detection, candidate filtering & completion
 * - Breadcrumbs, outline heading extraction, jump-to-heading & W14 block reorder
 * - W4 `EmptyPageStarter`, W17 `ImageLightboxModal`, W18 `PageVersionHistoryModal`, W25/W26 `EmbedNodeView`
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
import { isToneIconName } from "../../ui/ToneIcon";
import {
  applyWikiLinkCompletion,
  buildBlockMathMarkdown,
  buildCalloutMarkdown,
  buildInlineMathMarkdown,
  buildMermaidMarkdown,
  buildNodeBreadcrumbs,
  buildPastedFileMarkdown,
  buildToggleMarkdown,
  computeBlockHandleBaselineOffset,
  computeLineDiff,
  detectWikiLinkInSession,
  detectWikiLinkInText,
  executeSlashCommand,
  extractCalloutBlocks,
  extractFdbEmbeds,
  extractHeadingPositionsFromDoc,
  extractImageDirectives,
  extractLatexMathBlocks,
  extractMermaidBlocks,
  extractToggleBlocks,
  filterSlashCommands,
  filterWikiLinkCandidates,
  formatImageDirective,
  getBlockTurnIntoKind,
  getSessionMarkdown,
  getStarterTemplateMarkdown,
  jumpToHeadingPosition,
  listTopLevelBlocks,
  normalizeLinkHref,
  normalizeWikiLinksMarkdown,
  parseFdbEmbedBlocks,
  parseImageDirective,
  parseLocalFileUri,
  readSelectionFormatState,
  reorderBlockToIndex,
  shouldShowBubbleMenu,
  SLASH_COMMANDS,
  type StarterTemplateId,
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
  test("filters slash commands across English ids, Chinese titles, and keywords including W15/W16 blocks", () => {
    expect(filterSlashCommands("").length).toBe(SLASH_COMMANDS.length);
    expect(filterSlashCommands("h2")[0]?.id).toBe("h2");
    expect(filterSlashCommands("todo")[0]?.id).toBe("task");
    expect(filterSlashCommands("多维表")[0]?.id).toBe("embed-table");
    expect(filterSlashCommands("callout")[0]?.id).toBe("callout");
    expect(filterSlashCommands("折叠")[0]?.id).toBe("toggle");
    expect(filterSlashCommands("latex")[0]?.id).toBe("math");
    expect(filterSlashCommands("mermaid")[0]?.id).toBe("mermaid");
    expect(filterSlashCommands("embed")[0]?.id).toBe("embed");
    expect(filterSlashCommands("table").map((c) => c.id)).toContain("table");
    expect(filterSlashCommands("table").map((c) => c.id)).toContain("embed-table");
    expect(filterSlashCommands("nonexistent-xyz")).toEqual([]);
  });

  test("executes slash commands to insert headings, lists, tasks, quote, callout, toggle, code, math, mermaid, divider, table, and fdb-embed Markdown", () => {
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

      // W15: Callout block
      session.setContent("/callout", "markdown");
      expect(executeSlashCommand(session, "callout", { from: 1, to: 9 })).toBe(true);
      const calloutMd = getSessionMarkdown(session);
      expect(calloutMd).toContain("[!NOTE]");
      expect(extractCalloutBlocks(calloutMd).length).toBe(1);

      // W15: Toggle collapsible block
      session.setContent("/toggle", "markdown");
      expect(executeSlashCommand(session, "toggle", { from: 1, to: 8 })).toBe(true);
      const toggleMd = getSessionMarkdown(session);
      expect(toggleMd).toContain("<details>");
      expect(toggleMd).toContain("<summary>折叠标题</summary>");
      expect(toggleMd).toContain("</details>");
      expect(extractToggleBlocks(toggleMd)[0]?.summary).toBe("折叠标题");

      // Code block
      session.setContent("/code", "markdown");
      expect(executeSlashCommand(session, "code", { from: 1, to: 6 })).toBe(true);
      session.insertContent("const ok = true;");
      expect(session.getMarkdown()).toContain("```");
      expect(session.getMarkdown()).toContain("const ok = true;");

      // W16: Math block
      session.setContent("/math", "markdown");
      expect(executeSlashCommand(session, "math", { from: 1, to: 6 })).toBe(true);
      const mathMd = getSessionMarkdown(session);
      expect(mathMd).toContain("$$");
      expect(mathMd).toContain("E = mc^2");
      expect(extractLatexMathBlocks(mathMd)[0]?.display).toBe(true);

      // W16: Mermaid diagram block
      session.setContent("/mermaid", "markdown");
      expect(executeSlashCommand(session, "mermaid", { from: 1, to: 9 })).toBe(true);
      const mermaidMd = getSessionMarkdown(session);
      expect(mermaidMd).toContain("```mermaid");
      expect(extractMermaidBlocks(mermaidMd)[0]?.diagramType).toBe("flowchart");
      expect(extractMermaidBlocks(mermaidMd)[0]?.edgeCount).toBe(1);

      // Horizontal rule
      session.setContent("/hr", "markdown");
      expect(executeSlashCommand(session, "divider", { from: 1, to: 4 })).toBe(true);
      expect(session.getMarkdown()).toMatch(/---|___|\*\*\*/);

      // Table
      session.setContent("/table", "markdown");
      expect(executeSlashCommand(session, "table", { from: 1, to: 7 })).toBe(true);
      expect(session.getJSON().content?.some((n) => n.type === "table")).toBe(true);

      // fdb-embed table block (URI format)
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

      // Live fdb-embed JSON block
      session.setContent("/embed", "markdown");
      expect(
        executeSlashCommand(session, "embed", { from: 1, to: 7 }, { embedKind: "table", embedId: "tbl_live" }),
      ).toBe(true);
      const liveEmbedMd = session.getMarkdown();
      expect(liveEmbedMd).toContain('{"kind":"table","id":"tbl_live"}');
      const parsedBlocks = parseFdbEmbedBlocks(liveEmbedMd);
      expect(parsedBlocks.length).toBe(1);
      expect(parsedBlocks[0]?.kind).toBe("table");
      expect(parsedBlocks[0]?.id).toBe("tbl_live");
    } finally {
      session.dispose();
    }
  });
});

describe("W14–W17 & W25–W26 pure markdown parsers, block turn-into & reorder helpers", () => {
  test("parses both JSON and YAML fdb-embed blocks cleanly", () => {
    const md = [
      "```fdb-embed",
      '{"kind":"table","id":"tbl-1","view":"kanban","title":"任务看板"}',
      "```",
      "",
      "```fdb-embed",
      "uri: fdb://team/file/file-9",
      "```",
      "",
      "```fdb-embed",
      '{"kind":"meeting","id":"mtg-42","pluginId":"ext.audio"}',
      "```",
    ].join("\n");

    const blocks = parseFdbEmbedBlocks(md);
    expect(blocks.length).toBe(3);
    expect(blocks[0]).toMatchObject({
      kind: "table",
      id: "tbl-1",
      view: "kanban",
      title: "任务看板",
      uri: "fdb://default/table/tbl-1",
    });
    expect(blocks[1]).toMatchObject({
      kind: "file",
      id: "file-9",
      spaceId: "team",
      uri: "fdb://team/file/file-9",
    });
    expect(blocks[2]).toMatchObject({
      kind: "meeting",
      id: "mtg-42",
      pluginId: "ext.audio",
    });
  });

  test("extracts Mermaid blocks and LaTeX display/inline math while ignoring fenced/inline code", () => {
    const md = [
      "行内公式 $a^2 + b^2 = c^2$ 与代码 `$not_math$`。",
      "",
      "$$",
      "\\int_0^1 x^2 dx = \\frac{1}{3}",
      "$$",
      "",
      "```mermaid",
      "flowchart LR",
      "  Start[开始] --> Review[评审]",
      "  Review --> Ship[发布]",
      "```",
      "",
      "```ts",
      "const price = '$100$';",
      "```",
    ].join("\n");

    const maths = extractLatexMathBlocks(md);
    expect(maths.length).toBe(2);
    expect(maths[0]).toMatchObject({ display: false, expression: "a^2 + b^2 = c^2" });
    expect(maths[1]?.display).toBe(true);
    expect(maths[1]?.expression).toContain("\\int_0^1");

    const diagrams = extractMermaidBlocks(md);
    expect(diagrams.length).toBe(1);
    expect(diagrams[0]).toMatchObject({
      diagramType: "flowchart",
      nodeCount: 3,
      edgeCount: 2,
    });
  });

  test("parses, extracts, and formats Markdown image directives with caption, width, and align", () => {
    const parsedPx = parseImageDirective("![架构图|width=480|align=center](https://cdn.fdbase.dev/a.png)");
    expect(parsedPx).toMatchObject({
      url: "https://cdn.fdbase.dev/a.png",
      caption: "架构图",
      width: 480,
      align: "center",
    });

    const parsedPct = parseImageDirective("![看板截图|width=75%|align=right](https://cdn.fdbase.dev/b.png)");
    expect(parsedPct).toMatchObject({
      caption: "看板截图",
      widthPercent: 75,
      align: "right",
    });

    const formatted = formatImageDirective({
      url: "https://cdn.fdbase.dev/c.png",
      caption: "流程图",
      widthPercent: 50,
      align: "left",
    });
    expect(formatted).toBe("![流程图|width=50%|align=left](https://cdn.fdbase.dev/c.png)");

    const extracted = extractImageDirectives(
      `正文\n\n${formatted}\n\n\`\`\`md\n![ignored](https://example.com/x.png)\n\`\`\``,
    );
    expect(extracted.length).toBe(1);
    expect(extracted[0]?.caption).toBe("流程图");
  });

  test("supports callout/toggle turnBlockInto, W14 reorderBlockToIndex, and structured computeLineDiff", () => {
    const session = createTestSession("第一段\n\n第二段\n\n第三段");
    try {
      const blocks = listTopLevelBlocks(session.getJSON());
      expect(turnBlockInto(session, blocks[0], "callout")).toBe(true);
      expect(getBlockTurnIntoKind(listTopLevelBlocks(session.getJSON())[0])).toBe("callout");

      expect(turnBlockInto(session, listTopLevelBlocks(session.getJSON())[1], "toggle")).toBe(true);
      expect(getBlockTurnIntoKind(listTopLevelBlocks(session.getJSON())[1])).toBe("toggle");

      // Reorder block 2 ("第三段") to index 0
      expect(reorderBlockToIndex(session, 2, 0)).toBe(true);
      const md = getSessionMarkdown(session);
      expect(md.indexOf("第三段")).toBeLessThan(md.indexOf("第一段"));
      expect(reorderBlockToIndex(session, 0, 0)).toBe(false);
    } finally {
      session.dispose();
    }

    const diff = computeLineDiff("line 1\nold line\nline 3", "line 1\nnew line\nline 3");
    expect(diff).toEqual([
      { kind: "context", text: "line 1" },
      { kind: "removed", text: "old line" },
      { kind: "added", text: "new line" },
      { kind: "context", text: "line 3" },
    ]);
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

      // Unset link, toggle inline code, turn back to paragraph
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
    expect(candidates[0]?.title).toBe("规范评审清单");
    expect(candidates[1]?.title).toBe("视觉规范");
    expect(candidates[1]?.folderTitle).toBe("规范库");
    expect(candidates[candidates.length - 1]?.isCreateOption).toBe(true);
    expect(candidates[candidates.length - 1]?.title).toBe("规范");

    const exact = filterWikiLinkCandidates(sampleNodes, "视觉规范", "p2");
    expect(exact.some((c) => c.isCreateOption)).toBe(false);
  });

  test("completes [[query in a live RichEditorSession and absorbs trailing ]]", () => {
    const session = createTestSession("参考 [[视]]");
    try {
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

describe("New editor polish components headless UI flows (W4, W17, W18, W25, W26, W27)", () => {
  test("EmptyPageStarter converts to table, uploads file, and applies one of 3 templates", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-components");
    await app.waitFor("id:empty-page-starter");

    await app.press("id:empty-starter-table");
    await app.waitFor("text:event:convert-table");

    await app.press("id:empty-starter-file");
    await app.waitFor("text:event:upload-file");

    await app.press("id:empty-starter-templates");
    await app.waitFor("id:empty-starter-template-picker");
    await app.waitFor("id:empty-starter-template-meeting-notes");
    await app.waitFor("id:empty-starter-template-project-spec");
    await app.waitFor("id:empty-starter-template-weekly-review");

    await app.press("id:empty-starter-template-project-spec");
    await app.waitFor("text:event:template:project-spec");
    expect(app.count("id:empty-page-starter")).toBe(0);
  });

  test("SelectionBubbleBar W27 Ask AI streams diff preview and supports Replace / Insert below / Discard", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-components");
    await app.waitFor("id:bubble-ask-ai");

    await app.press("id:bubble-ask-ai");
    await app.waitFor("id:bubble-ai-panel");
    await app.waitFor("id:bubble-ai-action-polish");
    await app.waitFor("id:bubble-ai-action-shorten");
    await app.waitFor("id:bubble-ai-action-expand");
    await app.waitFor("id:bubble-ai-action-translate");
    await app.waitFor("id:bubble-ai-action-extract_tasks");

    await app.press("id:bubble-ai-action-polish");
    await app.waitFor("id:bubble-ai-diff");
    await app.press("id:bubble-ai-replace");
    await app.waitFor("text:event:ai-replace:[polish] 原始段落内容 (refined)");
    expect(app.count("id:bubble-ai-panel")).toBe(0);

    // Reopen -> shorten -> Insert below
    await app.press("id:bubble-ask-ai");
    await app.waitFor("id:bubble-ai-action-shorten");
    await app.press("id:bubble-ai-action-shorten");
    await app.waitFor("id:bubble-ai-diff");
    await app.press("id:bubble-ai-insert-below");
    await app.waitFor("text:event:ai-insert:[shorten] 原始段落内容 (refined)");
  });

  test("EmbedNodeView renders interactive table, dual-sided file, meeting card, and locked plugin fallback", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-components");
    await app.waitFor("id:embed-table-card");
    await app.waitFor("id:embed-file-card");
    await app.waitFor("id:embed-calendar-card");

    // Table embed: switch saved view, toggle checkbox, quick search filter
    await app.press("id:embed-table-view-view-p0");
    await app.waitFor("text:event:table-view:view-p0");

    await app.press("id:embed-table-check-r1");
    await app.waitFor("text:event:table-check:r1:1");

    await app.type("id:embed-table-search", "版本历史");
    await app.waitUntil(() => app.count("id:embed-table-row-r1") === 0);
    expect(app.count("id:embed-table-row-r2")).toBe(1);

    // File embed: toggle between Original Preview & Refinery Summary
    await app.waitFor("id:embed-file-preview-pane");
    await app.press("id:embed-file-side-refinery");
    await app.waitFor("id:embed-file-refinery-pane");
    expect(app.texts().some((line) => line.includes("Refinery 摘要"))).toBe(true);

    // Disabled plugin graceful lock fallback
    await app.press("id:harness-toggle-embed-lock");
    await app.waitFor("id:embed-node-locked");
    await app.press("id:embed-enable-plugin-btn");
    await app.waitFor("text:event:enable-plugin:core.table");
  });

  test("ImageLightboxModal adjusts zoom, alignment, width preset, caption, and applies layout", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-components");
    await app.press("id:harness-open-lightbox");
    await app.waitFor("id:image-lightbox-modal");

    await app.press("id:image-lightbox-zoom-in");
    await app.waitFor("text:125%");
    await app.press("id:image-lightbox-align-left");
    await app.press("id:image-lightbox-width-75");
    await app.press("id:image-lightbox-apply-btn");
    await app.waitFor("text:event:image:left:75:系统架构图");
  });

  test("PageVersionHistoryModal lists versions, renders native DiffView, and restores selected snapshot", async () => {
    const app = await open("./editor/EditorTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildEditorNetwork(),
    });
    await app.press("id:harness-mode-components");
    await app.press("id:harness-open-history");
    await app.waitFor("id:page-version-history-modal");
    await app.waitFor("id:version-history-item-ver-1");
    await app.waitFor("id:version-history-diff-view");

    await app.press("id:version-history-layout-split");
    await app.press("id:version-history-item-ver-1");
    await app.waitFor("id:version-history-restore-btn");
    await app.press("id:version-history-restore-btn");
    await app.waitFor("text:event:restore:ver-1");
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

    // Delete current doc and restore via Undo toast (via `•••` menu or direct button)
    if (app.count("id:pages-delete-btn") > 0) {
      await app.press("id:pages-delete-btn");
    } else {
      await app.press("id:chrome-more-btn");
      await app.waitFor("id:pages-delete-btn");
      await app.press("id:pages-delete-btn");
    }
    await app.waitFor("text:撤销");
    await app.press("text:撤销");
    await app.waitFor("text:未命名文档");
  });
});

describe("W2/W4/W8/W14/W15/W16/W27 editor widgets, starter templates, and lossless builders", () => {
  const FORBIDDEN_EMOJI_OR_GLYPH_RE =
    /(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|[🔗★☆☺🖼☐❝✕🗑📋✏⧉⋮])/u;

  test("registers valid ToneIcons on all slash commands and builds/parses Callout, Toggle, Math, Mermaid losslessly", () => {
    for (const cmd of SLASH_COMMANDS) {
      expect(isToneIconName(cmd.icon)).toBe(true);
    }
    expect(filterSlashCommands("callout")[0]?.icon).toBe("alert-circle");
    expect(filterSlashCommands("toggle")[0]?.icon).toBe("chevron-right");
    expect(filterSlashCommands("math")[0]?.icon).toBe("sigma");
    expect(filterSlashCommands("mermaid")[0]?.icon).toBe("workflow");

    const combined = [
      buildCalloutMarkdown("TIP", "纯 Markdown 无损投影"),
      "",
      buildToggleMarkdown("展开细节", "折叠正文内容"),
      "",
      `行内公式 ${buildInlineMathMarkdown("a^2 + b^2 = c^2")} 与块级公式：`,
      "",
      buildBlockMathMarkdown("\\int_0^1 x^2 \\, dx = \\frac{1}{3}"),
      "",
      buildMermaidMarkdown("flowchart TD\n  A[Start] --> B[End]"),
    ].join("\n");

    expect(extractCalloutBlocks(combined)).toEqual([
      { tone: "TIP", body: "纯 Markdown 无损投影" },
    ]);
    expect(extractToggleBlocks(combined)).toEqual([
      { summary: "展开细节", body: "折叠正文内容" },
    ]);
    const maths = extractLatexMathBlocks(combined);
    expect(maths.length).toBe(2);
    expect(maths[0]?.display).toBe(false);
    expect(maths[1]?.display).toBe(true);
    expect(extractMermaidBlocks(combined)[0]?.diagramType).toBe("flowchart");
  });

  test("generates clean zero-Emoji starter templates (ZH/EN) and computes block handle baseline offsets", () => {
    const ids: StarterTemplateId[] = ["meeting", "prd", "weekly"];
    for (const id of ids) {
      for (const isZh of [true, false]) {
        const tpl = getStarterTemplateMarkdown(id, isZh);
        expect(tpl.title.trim().length).toBeGreaterThan(0);
        expect(tpl.content.trim().length).toBeGreaterThan(20);
        expect(FORBIDDEN_EMOJI_OR_GLYPH_RE.test(tpl.title)).toBe(false);
        expect(FORBIDDEN_EMOJI_OR_GLYPH_RE.test(tpl.content)).toBe(false);
      }
    }

    const session = createTestSession("# 一级标题\n\n## 二级标题\n\n正文\n\n```ts\nconst ok = 1;\n```");
    try {
      const blocks = listTopLevelBlocks(session.getJSON());
      expect(computeBlockHandleBaselineOffset(blocks[0])).toBe(4);
      expect(computeBlockHandleBaselineOffset(blocks[1])).toBe(2);
      expect(computeBlockHandleBaselineOffset(blocks[2])).toBe(0);
      expect(computeBlockHandleBaselineOffset(blocks[3])).toBe(6);
    } finally {
      session.dispose();
    }
  });

  test("renders zero-emoji BlockSideHandles/BlockActionMenu/BlockDropIndicator and simple-callback SelectionBubbleBar AI menu", async () => {
    const app = await open("./editor/EditorWidgetsTestHarness.tsx", {
      width: 960,
      height: 720,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:editor-widgets-harness");

    // 1. W4 EmptyPageStarter pills & inline template picker
    await app.waitFor("id:empty-page-starter");
    expect(app.texts()).toContain("直接写作，或转换为");
    await app.press("id:empty-starter-templates");
    await app.waitFor("id:empty-starter-template-meeting-notes");
    await app.press("id:empty-starter-template-meeting-notes");
    await app.waitFor("text:starter:template:meeting-notes");
    await app.press("id:empty-starter-templates");
    await app.waitFor("id:empty-starter-template-weekly-review");
    await app.press("id:empty-starter-template-weekly-review");
    await app.waitFor("text:starter:template:weekly-review");

    // 2. W2 + W8 + W14 BlockSideHandles, BlockDropIndicator & zero-emoji BlockActionMenu
    await app.waitFor("id:editor-block-handles");
    expect(app.count("id:editor-block-drop-indicator")).toBe(0);
    await app.press("id:widgets-toggle-drag");
    await app.waitFor("id:editor-block-drop-indicator");
    await app.press("id:widgets-toggle-drag");
    expect(app.count("id:editor-block-drop-indicator")).toBe(0);

    await app.press("id:editor-block-menu-btn");
    await app.waitFor("id:block-action-menu");
    const allTexts = app.texts().join(" ");
    expect(FORBIDDEN_EMOJI_OR_GLYPH_RE.test(allTexts)).toBe(false);
    expect(app.texts()).not.toContain("+");
    expect(app.texts()).not.toContain("⋮⋮");

    await app.press("id:block-action-turn-callout");
    await app.waitUntil(() => app.count("id:block-action-menu") === 0);
    await app.waitFor("text:block:turn:callout");

    // 3. W27 SelectionBubbleBar fire-and-forget AI callback mode + hide when omitted
    await app.waitFor("id:bubble-ask-ai");
    expect(app.count("id:bubble-ai-panel")).toBe(0);
    await app.press("id:bubble-ask-ai");
    await app.waitFor("id:bubble-ai-panel");
    expect(app.texts()).toContain("润色");
    expect(app.texts()).toContain("精简");
    expect(app.texts()).toContain("扩写");
    expect(app.texts()).toContain("翻译");
    expect(app.texts()).toContain("提待办");

    await app.press("id:bubble-ai-action-extract_tasks");
    expect(app.count("id:bubble-ai-panel")).toBe(0);
    await app.waitFor("text:ai:extract_tasks");

    await app.press("id:widgets-toggle-ai");
    expect(app.count("id:bubble-ask-ai")).toBe(0);
  });
});
