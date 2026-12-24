import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildWikiAssetPath,
  extractMarkdownHeadings,
  roundtripWikiMarkdown,
} from "../components/spaces/wiki-nodes-core.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Wiki Editor Markdown <-> Lexical Lossless Round-Trip (Issue #118)", () => {
  it("preserves H1-H3 headings, inline styles, and fdb:// links across MD -> Lexical -> MD", () => {
    const input = [
      "# Enterprise Knowledge Base",
      "",
      "## Architecture Overview",
      "",
      "### Core Principles",
      "",
      "Read the **strict** *Markdown-first* `spec` in [Design Doc](fdb://eng/kb/doc/doc-001).",
    ].join("\n");

    const out = roundtripWikiMarkdown(input);
    assert.match(out, /^# Enterprise Knowledge Base/m);
    assert.match(out, /^## Architecture Overview/m);
    assert.match(out, /^### Core Principles/m);
    assert.match(out, /\*\*strict\*\*/);
    assert.match(out, /\*Markdown-first\*/);
    assert.match(out, /`spec`/);
    assert.match(out, /\[Design Doc\]\(fdb:\/\/eng\/kb\/doc\/doc-001\)/);

    // Second round-trip must be completely idempotent.
    assert.equal(roundtripWikiMarkdown(out), out);
  });

  it("preserves task checklists (- [ ] / - [x]), bullet lists, and ordered lists", () => {
    const input = [
      "- [ ] Draft specification",
      "- [x] Ship Lexical Wiki editor",
      "",
      "- Alpha item",
      "- Beta item",
      "",
      "1. First step",
      "2. Second step",
    ].join("\n");

    const out = roundtripWikiMarkdown(input);
    assert.match(out, /- \[ \] Draft specification/);
    assert.match(out, /- \[x\] Ship Lexical Wiki editor/);
    assert.match(out, /- Alpha item/);
    assert.match(out, /- Beta item/);
    assert.match(out, /1\. First step/);
    assert.match(out, /2\. Second step/);
    assert.equal(roundtripWikiMarkdown(out), out);
  });

  it("preserves GFM tables with headers and body cells across round-trip", () => {
    const input = [
      "| Module | Owner | Status |",
      "| --- | --- | --- |",
      "| Wiki Editor | Web | Ready |",
      "| Auto Backlinks | Collab | Ready |",
    ].join("\n");

    const out = roundtripWikiMarkdown(input);
    assert.match(out, /\| Module \| Owner \| Status \|/);
    assert.match(out, /\| --- \| --- \| --- \|/);
    assert.match(out, /\| Wiki Editor \| Web \| Ready \|/);
    assert.match(out, /\| Auto Backlinks \| Collab \| Ready \|/);
    assert.equal(roundtripWikiMarkdown(out), out);
  });

  it("preserves fenced code blocks, KaTeX math blocks, Mermaid diagrams, and <details> blocks", () => {
    const input = [
      "```typescript",
      "const answer: number = 42;",
      "```",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Doc] --> B[Backlink]",
      "```",
      "",
      "<details>",
      "<summary>Release checklist</summary>",
      "",
      "Verify bundle size and tests.",
      "</details>",
    ].join("\n");

    const out = roundtripWikiMarkdown(input);
    assert.match(out, /```typescript\nconst answer: number = 42;\n```/);
    assert.match(out, /\$\$\nE = mc\^2\n\$\$/);
    assert.match(out, /```mermaid\nflowchart LR\n  A\[Doc\] --> B\[Backlink\]\n```/);
    assert.match(
      out,
      /<details>\n<summary>Release checklist<\/summary>\n\nVerify bundle size and tests\.\n<\/details>/,
    );
    assert.equal(roundtripWikiMarkdown(out), out);
  });

  it("preserves GFM Callouts (> [!NOTE|WARNING]), standalone fdb:// resource cards, and images", () => {
    const input = [
      "> [!NOTE]",
      "> Zero proprietary format — stored as plain UTF-8 Markdown.",
      "",
      "> [!WARNING]",
      "> Concurrent edits trigger an optimistic lock conflict.",
      "",
      "fdb://sales/kb/doc/contract-2026",
      "",
      "![Architecture Diagram](/api/v1/spaces/eng/download?path=.assets%2Fspec%2Fabc123.png)",
    ].join("\n");

    const out = roundtripWikiMarkdown(input);
    assert.match(out, /> \[!NOTE\]\n> Zero proprietary format/);
    assert.match(out, /> \[!WARNING\]\n> Concurrent edits trigger/);
    assert.match(out, /^fdb:\/\/sales\/kb\/doc\/contract-2026$/m);
    assert.match(
      out,
      /!\[Architecture Diagram\]\(\/api\/v1\/spaces\/eng\/download\?path=\.assets%2Fspec%2Fabc123\.png\)/,
    );
    assert.equal(roundtripWikiMarkdown(out), out);
  });

  it("extracts H1-H3 TOC headings while ignoring fenced code blocks and builds deterministic .assets paths", () => {
    const md = [
      "# Main Title",
      "```md",
      "# Not a heading",
      "```",
      "## Section A",
      "### Detail 1",
      "## Section A",
      "#### Ignored H4",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    assert.deepEqual(headings, [
      { id: "main-title", level: 1, text: "Main Title" },
      { id: "section-a", level: 2, text: "Section A" },
      { id: "detail-1", level: 3, text: "Detail 1" },
      { id: "section-a-2", level: 2, text: "Section A" },
    ]);

    assert.equal(
      buildWikiAssetPath("guides/Q4 Roadmap.md", "Diagram.PNG", "abcdef0123456789fedcba"),
      ".assets/q4-roadmap/abcdef0123456789.png",
    );
  });

  it("enforces SpacesFilePreview.tsx decomposition budget (<= 600 LOC) and lazy Lexical isolation", () => {
    const previewPath = path.join(WEB_ROOT, "src/components/spaces/SpacesFilePreview.tsx");
    const previewSrc = fs.readFileSync(previewPath, "utf8");
    const previewLoc = previewSrc.endsWith("\n")
      ? previewSrc.split("\n").length - 1
      : previewSrc.split("\n").length;

    assert.ok(
      previewLoc <= 600,
      `SpacesFilePreview.tsx must stay <= 600 LOC after decomposition (got ${previewLoc})`,
    );
    assert.equal(
      /from\s+["'](?:lexical|@lexical\/)/.test(previewSrc),
      false,
      "SpacesFilePreview.tsx must never statically import lexical or @lexical/*",
    );

    const newFiles = [
      "src/components/spaces/SpacesFileHeader.tsx",
      "src/components/spaces/SpacesRefinedPane.tsx",
      "src/components/spaces/WikiEditorShell.tsx",
      "src/components/spaces/WikiSlashMenu.tsx",
      "src/components/spaces/WikiMentionPopover.tsx",
      "src/components/spaces/WikiTocSidebar.tsx",
      "src/components/spaces/WikiConflictMerge.tsx",
      "src/components/spaces/WikiNodeRenderers.tsx",
    ];
    for (const rel of newFiles) {
      const full = path.join(WEB_ROOT, rel);
      const src = fs.readFileSync(full, "utf8");
      const loc = src.endsWith("\n") ? src.split("\n").length - 1 : src.split("\n").length;
      assert.ok(loc <= 900, `${rel} exceeded 900 LOC budget: ${loc}`);
    }
  });
});
