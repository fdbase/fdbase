/**
 * Synchronous, zero-Wasm syntax highlighter backed by `highlight.js/lib/core`.
 * Parses highlighted output into safe token spans (no `dangerouslySetInnerHTML`)
 * mapped to `theme.css` semantic token classes so Light & Dark modes stay crisp.
 */
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('zsh', bash);
hljs.registerLanguage('shell', shell);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('patch', diff);
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('docker', dockerfile);
hljs.registerLanguage('go', go);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('toml', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('kt', kotlin);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('swift', swift);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('svg', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

export type CodeTokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'title'
  | 'type'
  | 'attr'
  | 'addition'
  | 'deletion';

export interface CodeToken {
  readonly text: string;
  readonly kind: CodeTokenKind;
}

const MAX_HIGHLIGHT_CHARS = 32_000;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function mapHljsClassToKind(classAttr: string): CodeTokenKind {
  if (classAttr.includes('hljs-comment') || classAttr.includes('hljs-quote')) {
    return 'comment';
  }
  if (
    classAttr.includes('hljs-keyword') ||
    classAttr.includes('hljs-selector-tag') ||
    classAttr.includes('hljs-meta')
  ) {
    return 'keyword';
  }
  if (
    classAttr.includes('hljs-string') ||
    classAttr.includes('hljs-regexp') ||
    classAttr.includes('hljs-template-variable')
  ) {
    return 'string';
  }
  if (classAttr.includes('hljs-number') || classAttr.includes('hljs-literal')) {
    return 'number';
  }
  if (classAttr.includes('hljs-title') || classAttr.includes('hljs-section')) {
    return 'title';
  }
  if (classAttr.includes('hljs-type') || classAttr.includes('hljs-built_in')) {
    return 'type';
  }
  if (
    classAttr.includes('hljs-attr') ||
    classAttr.includes('hljs-attribute') ||
    classAttr.includes('hljs-property') ||
    classAttr.includes('hljs-variable')
  ) {
    return 'attr';
  }
  if (classAttr.includes('hljs-addition')) return 'addition';
  if (classAttr.includes('hljs-deletion')) return 'deletion';
  return 'plain';
}

const TAG_RE = /<span class="([^"]+)">|<\/span>/g;

/**
 * Highlights a code snippet synchronously into flat React-safe tokens.
 */
export function highlightCodeToTokens(
  code: string,
  language: string,
): CodeToken[] {
  if (!code) return [];
  const normalizedLang = language.trim().toLowerCase();
  if (
    code.length > MAX_HIGHLIGHT_CHARS ||
    !normalizedLang ||
    !hljs.getLanguage(normalizedLang)
  ) {
    return [{ text: code, kind: 'plain' }];
  }

  let html: string;
  try {
    html = hljs.highlight(code, {
      language: normalizedLang,
      ignoreIllegals: true,
    }).value;
  } catch {
    return [{ text: code, kind: 'plain' }];
  }

  const tokens: CodeToken[] = [];
  const stack: CodeTokenKind[] = ['plain'];
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  TAG_RE.lastIndex = 0;
  while ((match = TAG_RE.exec(html)) !== null) {
    if (match.index > lastIdx) {
      const text = decodeHtmlEntities(html.slice(lastIdx, match.index));
      if (text) {
        tokens.push({ text, kind: stack[stack.length - 1] ?? 'plain' });
      }
    }
    if (match[1] !== undefined) {
      stack.push(mapHljsClassToKind(match[1]));
    } else if (stack.length > 1) {
      stack.pop();
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < html.length) {
    const tail = decodeHtmlEntities(html.slice(lastIdx));
    if (tail) {
      tokens.push({ text: tail, kind: stack[stack.length - 1] ?? 'plain' });
    }
  }

  return tokens;
}

/**
 * Splits flat highlighted tokens into per-line token arrays so line numbers
 * and collapsible previews keep exact syntax colors across every line.
 */
export function splitTokensIntoLines(tokens: readonly CodeToken[]): CodeToken[][] {
  const lines: CodeToken[][] = [[]];
  for (const tok of tokens) {
    const parts = tok.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i].length > 0) {
        lines[lines.length - 1].push({ text: parts[i], kind: tok.kind });
      }
    }
  }
  return lines;
}
