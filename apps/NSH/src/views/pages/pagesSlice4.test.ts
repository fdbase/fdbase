/**
 * Unit tests for Wave 2 Slice 4 `PagesView` modules (`pagesDocumentDerived`).
 */
import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";
import type { KbNode } from "../../lib/types";
import { createPageDocumentDerived } from "./pagesDocumentDerived";
import { createPageRichSession } from "./pagesEditorHelpers";

describe("PagesView Slice 4 extracted modules", () => {
  test("createPageDocumentDerived extracts headings, wikiLinks, backlinks, and filters KB tree", () => {
    const nodes = signal<KbNode[]>([
      {
        id: "p-1",
        space_id: "s-1",
        title: "Architecture",
        kind: "page",
        content_markdown: "# Intro\n\nSee [[Roadmap]].",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "p-2",
        space_id: "s-1",
        title: "Roadmap",
        kind: "page",
        content_markdown: "Back to [[Architecture]].",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const search = signal("");
    const md = signal("# Intro\n\nSee [[Roadmap]].");
    const session = createPageRichSession(md());

    const derived = createPageDocumentDerived({
      editorSession: session,
      getAllNodes: () => nodes(),
      getPagesOnly: () => nodes(),
      getSelectedPage: () => nodes()[0] ?? null,
      getTreeSearchCommitted: () => search(),
      getMarkdownMirror: () => md(),
      getDocSnapshot: () => null,
      isEditorComposing: () => false,
      getEditorScrollY: () => 0,
    });

    expect(derived.headings().map((h) => h.text)).toEqual(["Intro"]);
    expect(derived.wikiLinks()).toEqual(["Roadmap"]);
    expect(derived.backlinks().map((b) => b.pageId)).toEqual(["p-2"]);
    expect(derived.isEmptyPage()).toBe(false);

    search.set("back to");
    expect(derived.filteredTreeItems().map((i) => i.id)).toEqual(["p-2"]);

    md.set("");
    expect(derived.isEmptyPage()).toBe(true);
    session.dispose();
  });
});
