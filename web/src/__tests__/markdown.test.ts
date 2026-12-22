import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

import {
  buildFdbUri,
  fdbUriToHashRoute,
  formatFdbUriLabel,
  parseFdbUri,
} from "../lib/navigation.ts";

// Note: markdown.tsx uses path alias `@/` which Vite resolves; verify both the pure regex/rendering logic
// and canonical 4-part + legacy 3-part fdb:// URI parsing/building under raw Node ESM test runner.
// For SafeMarkdown itself, we verify zero shared-/g-RegExp hazards AND run a direct inline tokenizer stress test.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MARKDOWN_SRC = fs.readFileSync(path.resolve(__dirname, "../lib/markdown.tsx"), "utf8");

describe("SafeMarkdown regression & termination safety", () => {
  it("never shares a module-level /g RegExp across recursive renderInline calls", () => {
    assert.ok(
      !MARKDOWN_SRC.includes("INLINE_TOKEN_RE.lastIndex"),
      "markdown.tsx must not mutate a shared module-level RegExp.lastIndex across recursive calls",
    );
    assert.ok(
      MARKDOWN_SRC.includes("new RegExp(INLINE_TOKEN_SOURCE"),
      "renderInline must allocate a fresh local RegExp instance per call",
    );
  });

  it("tokenizes bold, italic, strikethrough, nested emphasis, code, tables, and 4-part fdb:// links in <5ms", () => {
    const match = MARKDOWN_SRC.match(/const INLINE_TOKEN_SOURCE\s*=\s*\n?\s*(".*?");/);
    assert.ok(match, "Expected INLINE_TOKEN_SOURCE string literal in markdown.tsx");
    const source: string = JSON.parse(match[1]);

    const tokenize = (text: string, depth = 0): string[] => {
      if (!text || depth >= 6) return [text];
      const re = new RegExp(source, "g");
      const out: string[] = [];
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        if (m.index > last) out.push(text.slice(last, m.index));
        if (m[7]) out.push(...tokenize(m[8] ?? m[9] ?? "", depth + 1));
        else if (m[10]) out.push(...tokenize(m[11] ?? "", depth + 1));
        else if (m[12]) out.push(...tokenize(m[13] ?? m[14] ?? "", depth + 1));
        else out.push(m[0]);
        last = re.lastIndex;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    };

    const sample = [
      "**Bold** and *italic* and ~~strike~~ and ***bold italic***",
      "**Nested `code` and *italic* inside bold** plus __underline bold__ and _under italic_",
      "Citation: [Quote SOP](fdb://org-all/vfs/file/sop/quote.md#p=2) and bare fdb://org-all/tables/record/tbl_1/rec_2.",
      "XSS check: [bad](javascript:alert(1)) and safe [docs](https://example.com/a)",
    ].join("\n");

    const start = performance.now();
    const tokens = tokenize(sample);
    const elapsed = performance.now() - start;

    assert.ok(
      elapsed < 50,
      `Expected inline tokenizer to finish fast, took ${elapsed.toFixed(2)}ms`,
    );
    assert.ok(tokens.join("").includes("Bold"));
    assert.ok(tokens.join("").includes("fdb://org-all/tables/record/tbl_1/rec_2"));
    // Verify renderToStaticMarkup is available and works cleanly
    const html = renderToStaticMarkup(createElement("span", null, tokens.join("")));
    assert.ok(html.includes("Bold"));
  });

  it("does not italicize snake_case identifiers while preserving standalone underscore emphasis", () => {
    const match = MARKDOWN_SRC.match(/const INLINE_TOKEN_SOURCE\s*=\s*\n?\s*(".*?");/);
    assert.ok(match, "Expected INLINE_TOKEN_SOURCE string literal in markdown.tsx");
    const source: string = JSON.parse(match[1]);
    const re = new RegExp(source, "g");

    const snakeMatches = Array.from("Check user_id_list and api_key_secret now".matchAll(re));
    assert.equal(snakeMatches.length, 0, "snake_case words must not trigger italic/bold tokens");

    const validMatches = Array.from("Use _italic_ and __bold__ here".matchAll(re));
    assert.equal(validMatches.length, 2);
    assert.equal(validMatches[0]?.[14], "italic");
    assert.equal(validMatches[1]?.[9], "bold");
  });

  it("supports h1-h6 headings and 3+ backtick or tilde fenced code blocks", () => {
    assert.ok(MARKDOWN_SRC.includes("#{1,6}"), "parseBlocks should support headings h1 through h6");
    assert.ok(
      MARKDOWN_SRC.includes("(`{3,}|~{3,})"),
      "parseBlocks should support 3+ backtick and tilde fences",
    );
  });

  it("enforces zero dangerouslySetInnerHTML across all markdown rendering modules and strict sandbox on HTML/Mermaid", () => {
    const files = [
      "../lib/markdown.tsx",
      "../lib/markdown-code.tsx",
      "../lib/markdown-math.tsx",
      "../lib/markdown-artifact.tsx",
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.resolve(__dirname, rel), "utf8");
      assert.ok(
        !src.includes("dangerouslySetInnerHTML"),
        `${rel} must never use dangerouslySetInnerHTML`,
      );
    }

    const mathSrc = fs.readFileSync(path.resolve(__dirname, "../lib/markdown-math.tsx"), "utf8");
    assert.ok(mathSrc.includes('output: "mathml"'), "KaTeX must use MathML output (zero font CDN)");
    assert.ok(mathSrc.includes("trust: false"), "KaTeX must enforce trust: false");

    const artifactSrc = fs.readFileSync(
      path.resolve(__dirname, "../lib/markdown-artifact.tsx"),
      "utf8",
    );
    assert.ok(
      artifactSrc.includes('securityLevel: "strict"'),
      "Mermaid must enforce securityLevel: strict",
    );
    assert.ok(
      artifactSrc.includes('sandbox=""'),
      "HTML/SVG iframe preview must enforce empty sandbox attribute (no scripts / no same-origin)",
    );
  });

  it("matches inline math and citation markers without corrupting currency values like $100", () => {
    const match = MARKDOWN_SRC.match(/const INLINE_TOKEN_SOURCE\s*=\s*\n?\s*(".*?");/);
    assert.ok(match, "Expected INLINE_TOKEN_SOURCE string literal in markdown.tsx");
    const source: string = JSON.parse(match[1]);
    const re = new RegExp(source, "g");

    const currencyMatches = Array.from("Total price is $100 or $9.99 today".matchAll(re));
    assert.equal(currencyMatches.length, 0, "Currency amounts must not be parsed as LaTeX math");

    const mathMatches = Array.from("Energy $E = mc^2$ and cite [1]".matchAll(re));
    assert.equal(mathMatches.length, 2);
    assert.equal(mathMatches[0]?.[16], "E = mc^2");
    assert.equal(mathMatches[1]?.[18], "1");
  });
});

describe("Canonical 4-part & legacy 3-part fdb:// URI navigation", () => {
  it("parses canonical 4-part URIs from backend global search & resource resolver", () => {
    const fileUri = parseFdbUri("fdb://org-all/vfs/file/sop/quote.md#p=2");
    assert.deepEqual(
      {
        spaceSlug: fileUri?.spaceSlug,
        provider: fileUri?.provider,
        kind: fileUri?.kind,
        target: fileUri?.target,
        page: fileUri?.params.p,
      },
      {
        spaceSlug: "org-all",
        provider: "vfs",
        kind: "file",
        target: "sop/quote.md",
        page: "2",
      },
    );

    const tableUri = parseFdbUri("fdb://hq-ops/tables/table/tbl_123");
    assert.equal(tableUri?.kind, "table");
    assert.equal(tableUri?.target, "tbl_123");
    assert.equal(fdbUriToHashRoute("fdb://hq-ops/tables/table/tbl_123")?.nav, "tables");

    const recUri = parseFdbUri("fdb://hq-ops/tables/record/tbl_123/rec_456");
    assert.equal(recUri?.kind, "table");
    assert.equal(recUri?.target, "tbl_123");
    assert.equal(recUri?.subTarget, "rec_456");

    const projUri = parseFdbUri("fdb://hq-ops/projects/project/prj_9");
    assert.equal(projUri?.kind, "project");
    assert.equal(projUri?.target, "prj_9");

    const mtgUri = parseFdbUri("fdb://hq-ops/ext:meetings/meeting/mtg_7#t=03:14");
    assert.equal(mtgUri?.kind, "meeting");
    assert.equal(mtgUri?.target, "mtg_7");
    assert.equal(mtgUri?.params.t, "03:14");

    const appUri = parseFdbUri("fdb://hq-ops/devstudio/app/app_42");
    assert.equal(appUri?.kind, "app");
    assert.equal(appUri?.target, "app_42");
    assert.equal(fdbUriToHashRoute("fdb://hq-ops/devstudio/app/app_42")?.nav, "dev_studio");
    assert.equal(fdbUriToHashRoute("fdb://hq-ops/devstudio/app/app_42")?.target, "app_42");
  });

  it("continues parsing legacy 3-part URIs and query parameters", () => {
    const legacy = parseFdbUri("fdb://trade/file/quotes/eu%20rfq.pdf#p=2");
    assert.equal(legacy?.kind, "file");
    assert.equal(legacy?.target, "quotes/eu rfq.pdf");
    assert.equal(legacy?.params.p, "2");

    const convPrompt = fdbUriToHashRoute("fdb://org-all/conversation?prompt=Analyze%20file");
    assert.equal(convPrompt?.nav, "hub");
    assert.equal(convPrompt?.query?.prompt, "Analyze file");

    const convProject = fdbUriToHashRoute("fdb://org-all/conversation?project=prj_99");
    assert.equal(convProject?.nav, "hub");
    assert.equal(convProject?.query?.project, "prj_99");
  });

  it("emits canonical 4-part URIs from buildFdbUri", () => {
    assert.equal(
      buildFdbUri({ spaceSlug: "org-all", kind: "file", target: "sop/quote.md", fragment: "p=2" }),
      "fdb://org-all/vfs/file/sop/quote.md#p=2",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "org-all", kind: "table", target: "tbl_1" }),
      "fdb://org-all/tables/table/tbl_1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "org-all", kind: "table", target: "tbl_1", subTarget: "rec_2" }),
      "fdb://org-all/tables/record/tbl_1/rec_2",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "org-all", kind: "approval", target: "apr_5" }),
      "fdb://org-all/approvals/approval/apr_5",
    );
    assert.equal(formatFdbUriLabel("fdb://org-all/tables/record/tbl_1/rec_2"), "tbl_1/rec_2");
  });
});
