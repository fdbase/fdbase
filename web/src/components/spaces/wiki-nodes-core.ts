import { CodeHighlightNode, CodeNode } from "@lexical/code";
import { AutoLinkNode, LinkNode } from "@lexical/link";
import { ListItemNode, ListNode } from "@lexical/list";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  BOLD_ITALIC_STAR,
  BOLD_ITALIC_UNDERSCORE,
  BOLD_STAR,
  BOLD_UNDERSCORE,
  CHECK_LIST,
  CODE,
  type ElementTransformer,
  HEADING,
  INLINE_CODE,
  ITALIC_STAR,
  ITALIC_UNDERSCORE,
  LINK,
  type MultilineElementTransformer,
  ORDERED_LIST,
  QUOTE,
  STRIKETHROUGH,
  type TextMatchTransformer,
  type Transformer,
  UNORDERED_LIST,
  isTableRowDivider,
} from "@lexical/markdown";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  TableCellHeaderStates,
  TableCellNode,
  TableNode,
  TableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $createTextNode,
  DecoratorNode,
  type EditorConfig,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
  createEditor,
} from "lexical";
import type { ReactNode } from "react";

export type WikiCalloutKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

export interface WikiHeadingItem {
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

export interface WikiNodeRendererRegistry {
  renderCallout?: (props: {
    nodeKey: NodeKey;
    kind: WikiCalloutKind;
    body: string;
    editor: LexicalEditor;
  }) => ReactNode;
  renderDetails?: (props: {
    nodeKey: NodeKey;
    summary: string;
    body: string;
    editor: LexicalEditor;
  }) => ReactNode;
  renderMath?: (props: { nodeKey: NodeKey; equation: string; editor: LexicalEditor }) => ReactNode;
  renderMermaid?: (props: { nodeKey: NodeKey; code: string; editor: LexicalEditor }) => ReactNode;
  renderImage?: (props: {
    nodeKey: NodeKey;
    src: string;
    altText: string;
    editor: LexicalEditor;
  }) => ReactNode;
  renderResourceCard?: (props: {
    nodeKey: NodeKey;
    uri: string;
    editor: LexicalEditor;
  }) => ReactNode;
}

const rendererRegistry: WikiNodeRendererRegistry = {};

export function registerWikiNodeRenderers(next: WikiNodeRendererRegistry): void {
  Object.assign(rendererRegistry, next);
}

// ---------------------------------------------------------------------------
// 1. WikiCalloutNode (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
// ---------------------------------------------------------------------------

export type SerializedWikiCalloutNode = Spread<
  { calloutKind: WikiCalloutKind; body: string },
  SerializedLexicalNode
>;

export class WikiCalloutNode extends DecoratorNode<ReactNode> {
  __calloutKind: WikiCalloutKind;
  __body: string;

  static getType(): string {
    return "wiki-callout";
  }

  static clone(node: WikiCalloutNode): WikiCalloutNode {
    return new WikiCalloutNode(node.__calloutKind, node.__body, node.__key);
  }

  static importJSON(serialized: SerializedWikiCalloutNode): WikiCalloutNode {
    return $createWikiCalloutNode(serialized.calloutKind, serialized.body);
  }

  constructor(calloutKind: WikiCalloutKind, body: string, key?: NodeKey) {
    super(key);
    this.__calloutKind = calloutKind;
    this.__body = body;
  }

  exportJSON(): SerializedWikiCalloutNode {
    return {
      ...super.exportJSON(),
      type: "wiki-callout",
      version: 1,
      calloutKind: this.__calloutKind,
      body: this.__body,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const el = document.createElement("div");
    el.className = "my-2";
    return el;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  getCalloutKind(): WikiCalloutKind {
    return this.getLatest().__calloutKind;
  }

  getBody(): string {
    return this.getLatest().__body;
  }

  setCallout(kind: WikiCalloutKind, body: string): void {
    const writable = this.getWritable();
    writable.__calloutKind = kind;
    writable.__body = body;
  }

  getTextContent(): string {
    return this.getLatest().__body;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderCallout?.({
        nodeKey: this.__key,
        kind: this.__calloutKind,
        body: this.__body,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiCalloutNode(kind: WikiCalloutKind = "NOTE", body = ""): WikiCalloutNode {
  return new WikiCalloutNode(kind, body);
}

export function $isWikiCalloutNode(node: LexicalNode | null | undefined): node is WikiCalloutNode {
  return node instanceof WikiCalloutNode;
}

// ---------------------------------------------------------------------------
// 2. WikiDetailsNode (<details><summary>...</summary>...</details>)
// ---------------------------------------------------------------------------

export type SerializedWikiDetailsNode = Spread<
  { summary: string; body: string },
  SerializedLexicalNode
>;

export class WikiDetailsNode extends DecoratorNode<ReactNode> {
  __summary: string;
  __body: string;

  static getType(): string {
    return "wiki-details";
  }

  static clone(node: WikiDetailsNode): WikiDetailsNode {
    return new WikiDetailsNode(node.__summary, node.__body, node.__key);
  }

  static importJSON(serialized: SerializedWikiDetailsNode): WikiDetailsNode {
    return $createWikiDetailsNode(serialized.summary, serialized.body);
  }

  constructor(summary: string, body: string, key?: NodeKey) {
    super(key);
    this.__summary = summary;
    this.__body = body;
  }

  exportJSON(): SerializedWikiDetailsNode {
    return {
      ...super.exportJSON(),
      type: "wiki-details",
      version: 1,
      summary: this.__summary,
      body: this.__body,
    };
  }

  createDOM(): HTMLElement {
    const el = document.createElement("div");
    el.className = "my-2";
    return el;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  getSummary(): string {
    return this.getLatest().__summary;
  }

  getBody(): string {
    return this.getLatest().__body;
  }

  setDetails(summary: string, body: string): void {
    const writable = this.getWritable();
    writable.__summary = summary;
    writable.__body = body;
  }

  getTextContent(): string {
    return `${this.getLatest().__summary}\n${this.getLatest().__body}`;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderDetails?.({
        nodeKey: this.__key,
        summary: this.__summary,
        body: this.__body,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiDetailsNode(summary = "", body = ""): WikiDetailsNode {
  return new WikiDetailsNode(summary, body);
}

export function $isWikiDetailsNode(node: LexicalNode | null | undefined): node is WikiDetailsNode {
  return node instanceof WikiDetailsNode;
}

// ---------------------------------------------------------------------------
// 3. WikiMathNode ($$ ... $$ KaTeX block)
// ---------------------------------------------------------------------------

export type SerializedWikiMathNode = Spread<{ equation: string }, SerializedLexicalNode>;

export class WikiMathNode extends DecoratorNode<ReactNode> {
  __equation: string;

  static getType(): string {
    return "wiki-math";
  }

  static clone(node: WikiMathNode): WikiMathNode {
    return new WikiMathNode(node.__equation, node.__key);
  }

  static importJSON(serialized: SerializedWikiMathNode): WikiMathNode {
    return $createWikiMathNode(serialized.equation);
  }

  constructor(equation: string, key?: NodeKey) {
    super(key);
    this.__equation = equation;
  }

  exportJSON(): SerializedWikiMathNode {
    return {
      ...super.exportJSON(),
      type: "wiki-math",
      version: 1,
      equation: this.__equation,
    };
  }

  createDOM(): HTMLElement {
    const el = document.createElement("div");
    el.className = "my-2";
    return el;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  getEquation(): string {
    return this.getLatest().__equation;
  }

  setEquation(equation: string): void {
    const writable = this.getWritable();
    writable.__equation = equation;
  }

  getTextContent(): string {
    return this.getLatest().__equation;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderMath?.({
        nodeKey: this.__key,
        equation: this.__equation,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiMathNode(equation = ""): WikiMathNode {
  return new WikiMathNode(equation);
}

export function $isWikiMathNode(node: LexicalNode | null | undefined): node is WikiMathNode {
  return node instanceof WikiMathNode;
}

// ---------------------------------------------------------------------------
// 4. WikiMermaidNode (```mermaid ... ```)
// ---------------------------------------------------------------------------

export type SerializedWikiMermaidNode = Spread<{ code: string }, SerializedLexicalNode>;

export class WikiMermaidNode extends DecoratorNode<ReactNode> {
  __code: string;

  static getType(): string {
    return "wiki-mermaid";
  }

  static clone(node: WikiMermaidNode): WikiMermaidNode {
    return new WikiMermaidNode(node.__code, node.__key);
  }

  static importJSON(serialized: SerializedWikiMermaidNode): WikiMermaidNode {
    return $createWikiMermaidNode(serialized.code);
  }

  constructor(code: string, key?: NodeKey) {
    super(key);
    this.__code = code;
  }

  exportJSON(): SerializedWikiMermaidNode {
    return {
      ...super.exportJSON(),
      type: "wiki-mermaid",
      version: 1,
      code: this.__code,
    };
  }

  createDOM(): HTMLElement {
    const el = document.createElement("div");
    el.className = "my-2";
    return el;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  getCode(): string {
    return this.getLatest().__code;
  }

  setCode(code: string): void {
    const writable = this.getWritable();
    writable.__code = code;
  }

  getTextContent(): string {
    return this.getLatest().__code;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderMermaid?.({
        nodeKey: this.__key,
        code: this.__code,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiMermaidNode(code = ""): WikiMermaidNode {
  return new WikiMermaidNode(code);
}

export function $isWikiMermaidNode(node: LexicalNode | null | undefined): node is WikiMermaidNode {
  return node instanceof WikiMermaidNode;
}

// ---------------------------------------------------------------------------
// 5. WikiImageNode (![alt](src))
// ---------------------------------------------------------------------------

export type SerializedWikiImageNode = Spread<
  { src: string; altText: string },
  SerializedLexicalNode
>;

export class WikiImageNode extends DecoratorNode<ReactNode> {
  __src: string;
  __altText: string;

  static getType(): string {
    return "wiki-image";
  }

  static clone(node: WikiImageNode): WikiImageNode {
    return new WikiImageNode(node.__src, node.__altText, node.__key);
  }

  static importJSON(serialized: SerializedWikiImageNode): WikiImageNode {
    return $createWikiImageNode(serialized.src, serialized.altText);
  }

  constructor(src: string, altText: string, key?: NodeKey) {
    super(key);
    this.__src = src;
    this.__altText = altText;
  }

  exportJSON(): SerializedWikiImageNode {
    return {
      ...super.exportJSON(),
      type: "wiki-image",
      version: 1,
      src: this.__src,
      altText: this.__altText,
    };
  }

  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "inline-block align-middle";
    return span;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): true {
    return true;
  }

  getSrc(): string {
    return this.getLatest().__src;
  }

  getAltText(): string {
    return this.getLatest().__altText;
  }

  setAltText(altText: string): void {
    const writable = this.getWritable();
    writable.__altText = altText;
  }

  getTextContent(): string {
    return `![${this.getLatest().__altText}](${this.getLatest().__src})`;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderImage?.({
        nodeKey: this.__key,
        src: this.__src,
        altText: this.__altText,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiImageNode(src: string, altText = ""): WikiImageNode {
  return new WikiImageNode(src, altText);
}

export function $isWikiImageNode(node: LexicalNode | null | undefined): node is WikiImageNode {
  return node instanceof WikiImageNode;
}

// ---------------------------------------------------------------------------
// 6. WikiResourceCardNode (standalone fdb://... line)
// ---------------------------------------------------------------------------

export type SerializedWikiResourceCardNode = Spread<{ uri: string }, SerializedLexicalNode>;

export class WikiResourceCardNode extends DecoratorNode<ReactNode> {
  __uri: string;

  static getType(): string {
    return "wiki-resource-card";
  }

  static clone(node: WikiResourceCardNode): WikiResourceCardNode {
    return new WikiResourceCardNode(node.__uri, node.__key);
  }

  static importJSON(serialized: SerializedWikiResourceCardNode): WikiResourceCardNode {
    return $createWikiResourceCardNode(serialized.uri);
  }

  constructor(uri: string, key?: NodeKey) {
    super(key);
    this.__uri = uri;
  }

  exportJSON(): SerializedWikiResourceCardNode {
    return {
      ...super.exportJSON(),
      type: "wiki-resource-card",
      version: 1,
      uri: this.__uri,
    };
  }

  createDOM(): HTMLElement {
    const el = document.createElement("div");
    el.className = "my-2";
    return el;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  getURI(): string {
    return this.getLatest().__uri;
  }

  getTextContent(): string {
    return this.getLatest().__uri;
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      rendererRegistry.renderResourceCard?.({
        nodeKey: this.__key,
        uri: this.__uri,
        editor,
      }) ?? null
    );
  }
}

export function $createWikiResourceCardNode(uri: string): WikiResourceCardNode {
  return new WikiResourceCardNode(uri);
}

export function $isWikiResourceCardNode(
  node: LexicalNode | null | undefined,
): node is WikiResourceCardNode {
  return node instanceof WikiResourceCardNode;
}

// ---------------------------------------------------------------------------
// Markdown Transformers (Lossless MD <-> Lexical)
// ---------------------------------------------------------------------------

function splitPipeCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function escapePipeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export const WIKI_CALLOUT_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [WikiCalloutNode],
  type: "multiline-element",
  regExpStart: /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i,
  regExpEnd: { optional: true, regExp: /^$/ },
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex, startMatch }) => {
    const kind = (startMatch[1] ?? "NOTE").toUpperCase() as WikiCalloutKind;
    const bodyLines: string[] = [];
    let endIdx = startLineIndex;
    for (let i = startLineIndex + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!/^>\s?/.test(line)) break;
      bodyLines.push(line.replace(/^>\s?/, ""));
      endIdx = i;
    }
    rootNode.append($createWikiCalloutNode(kind, bodyLines.join("\n")));
    return [true, endIdx];
  },
  replace: (rootNode, _children, startMatch, _endMatch, linesInBetween) => {
    const kind = (startMatch[1] ?? "NOTE").toUpperCase() as WikiCalloutKind;
    const body = (linesInBetween ?? []).map((l) => l.replace(/^>\s?/, "")).join("\n");
    rootNode.append($createWikiCalloutNode(kind, body));
  },
  export: (node) => {
    if (!$isWikiCalloutNode(node)) return null;
    const kind = node.getCalloutKind();
    const body = node.getBody();
    const lines = body ? body.split("\n") : [""];
    return [`> [!${kind}]`, ...lines.map((line) => (line ? `> ${line}` : ">"))].join("\n");
  },
};

export const WIKI_DETAILS_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [WikiDetailsNode],
  type: "multiline-element",
  regExpStart: /^\s*<details>\s*$/i,
  regExpEnd: /^\s*<\/details>\s*$/i,
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex }) => {
    let endIdx = -1;
    for (let i = startLineIndex + 1; i < lines.length; i += 1) {
      if (/^\s*<\/details>\s*$/i.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) return null;
    const inner = lines.slice(startLineIndex + 1, endIdx);
    let summary = "";
    const bodyLines: string[] = [];
    for (const line of inner) {
      const sumMatch = line.match(/^\s*<summary>(.*)<\/summary>\s*$/i);
      if (sumMatch && !summary) {
        summary = sumMatch[1].trim();
      } else {
        bodyLines.push(line);
      }
    }
    const body = bodyLines.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
    rootNode.append($createWikiDetailsNode(summary, body));
    return [true, endIdx];
  },
  replace: (rootNode, _children, _startMatch, _endMatch, linesInBetween) => {
    const body = (linesInBetween ?? []).join("\n").trim();
    rootNode.append($createWikiDetailsNode("", body));
  },
  export: (node) => {
    if (!$isWikiDetailsNode(node)) return null;
    const summary = node.getSummary();
    const body = node.getBody();
    return `<details>\n<summary>${summary}</summary>\n\n${body}\n</details>`;
  },
};

export const WIKI_MATH_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [WikiMathNode],
  type: "multiline-element",
  regExpStart: /^\s*\$\$/,
  regExpEnd: /\$\$\s*$/,
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex }) => {
    const trimmed = lines[startLineIndex].trim();
    if (trimmed.length > 4 && trimmed.startsWith("$$") && trimmed.endsWith("$$")) {
      rootNode.append($createWikiMathNode(trimmed.slice(2, -2).trim()));
      return [true, startLineIndex];
    }
    if (trimmed !== "$$") return null;
    for (let i = startLineIndex + 1; i < lines.length; i += 1) {
      if (lines[i].trim() === "$$") {
        const expr = lines
          .slice(startLineIndex + 1, i)
          .join("\n")
          .trim();
        rootNode.append($createWikiMathNode(expr));
        return [true, i];
      }
    }
    return null;
  },
  replace: (rootNode, _children, _startMatch, _endMatch, linesInBetween) => {
    rootNode.append($createWikiMathNode((linesInBetween ?? []).join("\n").trim()));
  },
  export: (node) => {
    if (!$isWikiMathNode(node)) return null;
    return `$$\n${node.getEquation()}\n$$`;
  },
};

export const WIKI_MERMAID_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [WikiMermaidNode],
  type: "multiline-element",
  regExpStart: /^\s*`{3,}mermaid\s*$/i,
  regExpEnd: /^\s*`{3,}\s*$/,
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex }) => {
    for (let i = startLineIndex + 1; i < lines.length; i += 1) {
      if (/^\s*`{3,}\s*$/.test(lines[i])) {
        const diagram = lines.slice(startLineIndex + 1, i).join("\n");
        rootNode.append($createWikiMermaidNode(diagram));
        return [true, i];
      }
    }
    return null;
  },
  replace: (rootNode, _children, _startMatch, _endMatch, linesInBetween) => {
    rootNode.append($createWikiMermaidNode((linesInBetween ?? []).join("\n")));
  },
  export: (node) => {
    if (!$isWikiMermaidNode(node)) return null;
    return `\`\`\`mermaid\n${node.getCode()}\n\`\`\``;
  },
};

export const WIKI_TABLE_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [TableNode, TableRowNode, TableCellNode],
  type: "multiline-element",
  regExpStart: /^\s*\|.+\|\s*$/,
  regExpEnd: { optional: true, regExp: /^$/ },
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex }) => {
    if (startLineIndex + 1 >= lines.length) return null;
    const dividerLine = lines[startLineIndex + 1].trim();
    if (!isTableRowDivider(dividerLine)) return null;

    const headerCells = splitPipeCells(lines[startLineIndex]);
    if (headerCells.length === 0) return null;

    const bodyRows: string[][] = [];
    let endIdx = startLineIndex + 1;
    for (let i = startLineIndex + 2; i < lines.length; i += 1) {
      const candidate = lines[i].trim();
      if (!candidate || !candidate.includes("|")) break;
      bodyRows.push(splitPipeCells(candidate));
      endIdx = i;
    }

    const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length));
    const tableNode = $createTableNode();

    const headerRow = $createTableRowNode();
    for (let c = 0; c < colCount; c += 1) {
      const cell = $createTableCellNode(TableCellHeaderStates.ROW);
      const p = $createParagraphNode();
      const text = headerCells[c] ?? "";
      if (text) p.append($createTextNode(text));
      cell.append(p);
      headerRow.append(cell);
    }
    tableNode.append(headerRow);

    for (const rowCells of bodyRows) {
      const row = $createTableRowNode();
      for (let c = 0; c < colCount; c += 1) {
        const cell = $createTableCellNode(TableCellHeaderStates.NO_STATUS);
        const p = $createParagraphNode();
        const text = rowCells[c] ?? "";
        if (text) p.append($createTextNode(text));
        cell.append(p);
        row.append(cell);
      }
      tableNode.append(row);
    }

    rootNode.append(tableNode);
    return [true, endIdx];
  },
  replace: () => {},
  export: (node) => {
    if (!$isTableNode(node)) return null;
    const rows = node.getChildren().filter($isTableRowNode);
    if (rows.length === 0) return null;

    const matrix: string[][] = rows.map((row) =>
      row
        .getChildren()
        .filter($isTableCellNode)
        .map((cell) => escapePipeCell(cell.getTextContent())),
    );
    const colCount = Math.max(1, ...matrix.map((r) => r.length));
    const padRow = (cells: string[]) => {
      const padded = [...cells];
      while (padded.length < colCount) padded.push("");
      return `| ${padded.join(" | ")} |`;
    };

    const lines: string[] = [];
    lines.push(padRow(matrix[0] ?? []));
    lines.push(`| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`);
    for (let i = 1; i < matrix.length; i += 1) {
      lines.push(padRow(matrix[i] ?? []));
    }
    return lines.join("\n");
  },
};

export const WIKI_RESOURCE_CARD_TRANSFORMER: ElementTransformer = {
  dependencies: [WikiResourceCardNode],
  type: "element",
  regExp: /^(fdb:\/\/[^\s<>"'`)\]]+)\s*$/i,
  replace: (parentNode, _children, match) => {
    const uri = (match[1] ?? "").trim();
    if (!uri) return false;
    parentNode.replace($createWikiResourceCardNode(uri));
    return true;
  },
  export: (node) => {
    if (!$isWikiResourceCardNode(node)) return null;
    return node.getURI();
  },
};

export const WIKI_IMAGE_TRANSFORMER: TextMatchTransformer = {
  dependencies: [WikiImageNode],
  type: "text-match",
  importRegExp: /!\[([^\]\n]*)\]\(([^)\s]+)\)/,
  regExp: /!\[([^\]\n]*)\]\(([^)\s]+)\)$/,
  trigger: ")",
  replace: (textNode, match) => {
    const altText = match[1] ?? "";
    const src = match[2] ?? "";
    if (!src) return;
    textNode.replace($createWikiImageNode(src, altText));
  },
  export: (node) => {
    if (!$isWikiImageNode(node)) return null;
    return `![${node.getAltText()}](${node.getSrc()})`;
  },
};

export const WIKI_EDITOR_NODES = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  CodeNode,
  CodeHighlightNode,
  LinkNode,
  AutoLinkNode,
  TableNode,
  TableRowNode,
  TableCellNode,
  WikiCalloutNode,
  WikiDetailsNode,
  WikiMathNode,
  WikiMermaidNode,
  WikiImageNode,
  WikiResourceCardNode,
];

export const WIKI_MARKDOWN_TRANSFORMERS: Transformer[] = [
  WIKI_CALLOUT_TRANSFORMER,
  WIKI_DETAILS_TRANSFORMER,
  WIKI_MATH_TRANSFORMER,
  WIKI_MERMAID_TRANSFORMER,
  WIKI_TABLE_TRANSFORMER,
  CODE,
  HEADING,
  CHECK_LIST,
  UNORDERED_LIST,
  ORDERED_LIST,
  QUOTE,
  WIKI_RESOURCE_CARD_TRANSFORMER,
  WIKI_IMAGE_TRANSFORMER,
  LINK,
  BOLD_ITALIC_STAR,
  BOLD_ITALIC_UNDERSCORE,
  BOLD_STAR,
  BOLD_UNDERSCORE,
  INLINE_CODE,
  ITALIC_STAR,
  ITALIC_UNDERSCORE,
  STRIKETHROUGH,
];

/**
 * Pure headless Markdown -> Lexical -> Markdown round-trip helper used by unit tests
 * and bidirectional Visual <-> Source synchronization.
 */
export function roundtripWikiMarkdown(markdown: string): string {
  const editor = createEditor({
    namespace: "fdbase-wiki-roundtrip",
    nodes: WIKI_EDITOR_NODES,
    onError: (err) => {
      throw err;
    },
  });
  let result = "";
  editor.update(
    () => {
      $convertFromMarkdownString(markdown.replace(/\r\n?/g, "\n"), WIKI_MARKDOWN_TRANSFORMERS);
      result = $convertToMarkdownString(WIKI_MARKDOWN_TRANSFORMERS);
    },
    { discrete: true },
  );
  return result;
}

/**
 * Extracts H1-H3 headings from Markdown text while ignoring fenced code blocks.
 */
export function extractMarkdownHeadings(markdown: string): WikiHeadingItem[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: WikiHeadingItem[] = [];
  const counts = new Map<string, number>();
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const open = line.match(/^\s*(`{3,}|~{3,})/);
      if (open) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      const m = line.match(/^\s*(#{1,3})\s+(.+?)\s*#*$/);
      if (m) {
        const level = m[1].length as 1 | 2 | 3;
        const text = m[2].trim();
        if (!text) continue;
        const base =
          text
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s-]/gu, "")
            .trim()
            .replace(/\s+/g, "-") || "section";
        const seen = counts.get(base) ?? 0;
        counts.set(base, seen + 1);
        const id = seen === 0 ? base : `${base}-${seen + 1}`;
        out.push({ id, level, text });
      }
    } else {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed.split("").every((c) => c === fenceChar)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  return out;
}

/**
 * Computes the canonical asset path `.assets/<doc-slug>/<hash>.<ext>` for pasted/dropped images.
 */
export function buildWikiAssetPath(docRelPath: string, fileName: string, hashHex: string): string {
  const baseName = (docRelPath.split("/").pop() ?? "doc").replace(/\.[^.]+$/, "");
  const docSlug =
    baseName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "wiki";
  const rawExt = fileName.includes(".") ? (fileName.split(".").pop() ?? "png") : "png";
  const ext = rawExt.toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
  const shortHash = hashHex.replace(/[^a-f0-9]/gi, "").slice(0, 16) || "asset";
  return `.assets/${docSlug}/${shortHash}.${ext}`;
}
