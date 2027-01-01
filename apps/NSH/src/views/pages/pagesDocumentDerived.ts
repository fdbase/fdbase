/**
 * Pure/reactive document-derived computeds extracted from `PageEditorCanvas`:
 * filtered KB tree items, heading positions, active outline heading, WikiLinks,
 * `fdb-embed` items/blocks, Mermaid diagrams, LaTeX math, image directives, empty-page state,
 * and backlinks.
 */
import { computed } from "nsh";
import type { RichEditorSession, RichNodeJSON, TreeItem } from "nsh/base";
import type { KbNode } from "../../lib/types";
import {
  type DocHeadingPosition,
  extractFdbEmbeds,
  extractHeadingPositionsFromDoc,
  extractImageDirectives,
  extractLatexMathBlocks,
  extractMermaidBlocks,
  type FdbEmbedItem,
  type LatexMathBlockItem,
  type MarkdownImageDirective,
  type MermaidBlockItem,
  type ParsedFdbEmbedBlock,
  parseFdbEmbedBlocks,
} from "../workspace/editor/editorHelpers";
import {
  buildKbTreeItems,
  extractMarkdownHeadings,
  extractWikiLinks,
  findBacklinks,
  type PageBacklink,
} from "../workspace/workspaceData";

export interface PageDocumentDerivedOptions {
  editorSession: RichEditorSession;
  getAllNodes: () => KbNode[];
  getPagesOnly: () => KbNode[];
  getSelectedPage: () => KbNode | null;
  getTreeSearchCommitted: () => string;
  getMarkdownMirror: () => string;
  getDocSnapshot: () => RichNodeJSON | null;
  isEditorComposing: () => boolean;
  getEditorScrollY: () => number;
}

export function createPageDocumentDerived(opts: PageDocumentDerivedOptions) {
  const filteredTreeItems = computed<TreeItem[]>(() => {
    const q = opts.getTreeSearchCommitted().trim().toLowerCase();
    const list = opts.getAllNodes().filter((n) => n.kind === "folder" || n.kind === "page");
    if (!q) {
      return buildKbTreeItems(list, ["folder", "page"]);
    }
    return list
      .filter(
        (n) =>
          n.kind === "page" &&
          (n.title.toLowerCase().includes(q) ||
            (n.content_markdown ?? "").toLowerCase().includes(q)),
      )
      .map((n) => ({ id: n.id, label: n.title }));
  });

  const headings = computed<DocHeadingPosition[]>(() => {
    const fromDoc = extractHeadingPositionsFromDoc(opts.getDocSnapshot());
    if (fromDoc.length > 0) return fromDoc;
    return extractMarkdownHeadings(opts.getMarkdownMirror()).map((h, idx) => ({
      id: h.id,
      index: idx,
      level: h.level,
      text: h.text,
      pos: 0,
    }));
  });

  const wikiLinks = computed<string[]>(() => extractWikiLinks(opts.getMarkdownMirror()));
  const fdbEmbeds = computed<FdbEmbedItem[]>(() => extractFdbEmbeds(opts.getMarkdownMirror()));
  const parsedEmbedBlocks = computed<ParsedFdbEmbedBlock[]>(() =>
    parseFdbEmbedBlocks(opts.getMarkdownMirror()),
  );
  const mermaidBlocks = computed<MermaidBlockItem[]>(() =>
    extractMermaidBlocks(opts.getMarkdownMirror()),
  );
  const mathBlocks = computed<LatexMathBlockItem[]>(() =>
    extractLatexMathBlocks(opts.getMarkdownMirror()).filter((m) => m.display),
  );
  const imageDirectives = computed<MarkdownImageDirective[]>(() =>
    extractImageDirectives(opts.getMarkdownMirror()),
  );

  const isEmptyPage = computed<boolean>(
    () =>
      Boolean(opts.getSelectedPage()) &&
      opts.getMarkdownMirror().trim().length === 0 &&
      !opts.isEditorComposing(),
  );

  const activeHeadingIndex = computed<number>(() => {
    const list = headings();
    if (list.length === 0) return -1;
    const scrollTop = opts.getEditorScrollY();
    let bestIdx = 0;
    for (let i = 0; i < list.length; i += 1) {
      const h = list[i];
      try {
        const coords = opts.editorSession.coordsAtPos(Math.max(1, h.pos + 1)) as {
          y?: number;
        } | null;
        if (coords && typeof coords.y === "number" && coords.y <= scrollTop + 72) {
          bestIdx = h.index;
        }
      } catch {
        // Fallback below if layout not measured yet
      }
    }
    return bestIdx;
  });

  const backlinks = computed<PageBacklink[]>(() => {
    const page = opts.getSelectedPage();
    if (!page) return [];
    return findBacklinks(opts.getPagesOnly(), page.title, page.id);
  });

  return {
    filteredTreeItems,
    headings,
    wikiLinks,
    fdbEmbeds,
    parsedEmbedBlocks,
    mermaidBlocks,
    mathBlocks,
    imageDirectives,
    isEmptyPage,
    activeHeadingIndex,
    backlinks,
  };
}
