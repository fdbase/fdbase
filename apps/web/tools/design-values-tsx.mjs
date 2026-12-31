#!/usr/bin/env node
/**
 * Static Tone UI design-token guard for `web/src/**\/*.{ts,tsx}`.
 * Adapted from Codync's design-values-tsx.mjs architecture.
 * Zero external dependencies — pure Node 20+ ESM.
 *
 * Rules:
 *   1. no-raw-color-in-tsx      — No hardcoded hex/rgb/hsl colors in JSX style, className, or SVG fill/stroke.
 *   2. no-hardcoded-px-in-style — No hardcoded px/rem/numeric fontSize, borderRadius, or padding/margin/gap in JSX style={{ ... }}.
 *   3. no-transition-all-in-tsx — No `transition: 'all ...'` or `transition-all` in TSX styles/strings.
 *   4. no-opacity-text-graying  — No fractional `opacity` (e.g. `opacity: 0.5`, `opacity-50`) graying in JSX style/className.
 *
 * Usage:
 *   node web/tools/design-values-tsx.mjs [targetDir]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage']);

const RAW_HEX_RE =
  /(?<![A-Za-z0-9_/-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F_-])/g;
const RAW_COLOR_FN_RE = /\b(?:rgba?|hsla?|oklch|oklab)\s*\(/gi;
const URL_FRAGMENT_RE = /url\(\s*['"]?#[A-Za-z0-9_-]+['"]?\s*\)/g;

const TAILWIND_ARBITRARY_COLOR_RE =
  /(?<![A-Za-z0-9_-])(?:bg|text|border|ring|outline|fill|stroke|from|via|to|accent|caret|decoration|divide|placeholder|shadow)-\[(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab)\([^\]]*\))\](?![A-Za-z0-9_-])/gi;

const TAILWIND_PALETTE_COLOR_RE =
  /(?<![A-Za-z0-9_-])(?:bg|text|border|ring|outline|fill|stroke|from|via|to|accent|caret|decoration|divide|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)(?:\/\d{1,3})?(?![A-Za-z0-9_-])/g;

const TRANSITION_ALL_CLASS_RE = /(?<![A-Za-z0-9_-])transition-all(?![A-Za-z0-9_-])/g;
const TRANSITION_ALL_CSS_RE = /\btransition(?:-property)?\s*:\s*all\b/gi;
const TRANSITION_ALL_VALUE_RE = /(?:^|,)\s*all(?:\s|$|,)/i;

const OPACITY_CLASS_RE =
  /(?<![A-Za-z0-9_-])opacity-(?:[1-9]\d?|\[0?\.\d+\])(?![A-Za-z0-9_-])/g;

const SPACING_PROPS = new Set([
  'padding',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'paddingInline',
  'paddingInlineStart',
  'paddingInlineEnd',
  'paddingBlock',
  'paddingBlockStart',
  'paddingBlockEnd',
  'margin',
  'marginTop',
  'marginRight',
  'marginBottom',
  'marginLeft',
  'marginInline',
  'marginInlineStart',
  'marginInlineEnd',
  'marginBlock',
  'marginBlockStart',
  'marginBlockEnd',
  'gap',
  'rowGap',
  'columnGap',
]);

const RADIUS_PROPS = new Set([
  'borderRadius',
  'borderTopLeftRadius',
  'borderTopRightRadius',
  'borderBottomLeftRadius',
  'borderBottomRightRadius',
  'borderStartStartRadius',
  'borderStartEndRadius',
  'borderEndStartRadius',
  'borderEndEndRadius',
]);

const FONT_SIZE_PROPS = new Set(['fontSize']);

const STATIC_LENGTH_RE = /(?<![\w#.-])(-?\d*\.?\d+)(px|rem|em)(?![\w-])/gi;
const STATIC_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Builds an array of character offsets where each 1-indexed line starts.
 */
function buildLineStarts(content) {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * Binary-searches the 1-indexed line number for a 0-indexed character offset.
 */
function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

/**
 * Masks JS/TS comments (`// ...`, `/* ... *\/`) with spaces while preserving
 * newlines and string/template literal contents so character offsets remain exact.
 */
function maskComments(src) {
  const chars = src.split('');
  const len = chars.length;
  let i = 0;

  while (i < len) {
    const ch = chars[i];
    const next = chars[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < len && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          break;
        }
        if (chars[i] !== '\n') {
          chars[i] = ' ';
        }
        i += 1;
      }
      continue;
    }

    // String literal ('...' or "...")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (chars[i] === '\\') {
          i += 2;
          continue;
        }
        if (chars[i] === quote || chars[i] === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Template literal (`...`)
    if (ch === '`') {
      i = skipTemplateLiteral(chars, i, true);
      continue;
    }

    i += 1;
  }

  return chars.join('');
}

/**
 * Advances past a template literal starting at `start` (which points to `` ` ``).
 * If `maskInnerComments` is true, masks comments inside `${ ... }` expressions.
 */
function skipTemplateLiteral(chars, start, maskInnerComments) {
  const len = chars.length;
  let i = start + 1;
  while (i < len) {
    if (chars[i] === '\\') {
      i += 2;
      continue;
    }
    if (chars[i] === '`') {
      return i + 1;
    }
    if (chars[i] === '$' && chars[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const ch = chars[i];
        const next = chars[i + 1];
        if (maskInnerComments && ch === '/' && next === '/') {
          while (i < len && chars[i] !== '\n') {
            chars[i] = ' ';
            i += 1;
          }
          continue;
        }
        if (maskInnerComments && ch === '/' && next === '*') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          while (i < len) {
            if (chars[i] === '*' && chars[i + 1] === '/') {
              chars[i] = ' ';
              chars[i + 1] = ' ';
              i += 2;
              break;
            }
            if (chars[i] !== '\n') chars[i] = ' ';
            i += 1;
          }
          continue;
        }
        if (ch === "'" || ch === '"') {
          const q = ch;
          i += 1;
          while (i < len) {
            if (chars[i] === '\\') {
              i += 2;
              continue;
            }
            if (chars[i] === q || chars[i] === '\n') {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (ch === '`') {
          i = skipTemplateLiteral(chars, i, maskInnerComments);
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * Given `src` (already comment-masked) and `openIdx` pointing to `{`,
 * returns the index of the matching `}`, or -1 if unmatched.
 */
function findMatchingBrace(src, openIdx) {
  const len = src.length;
  let depth = 0;
  let i = openIdx;

  while (i < len) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q || src[i] === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(src, i, false);
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Extracts all string literal and template quasi segments inside `src[start..end]`.
 * Each segment is `{ text, offset }` where `offset` is the absolute offset in `src`.
 */
function extractStringSegments(src, start = 0, end = src.length) {
  const segments = [];
  let i = start;

  while (i < end) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      const contentStart = i + 1;
      i += 1;
      while (i < end) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q || src[i] === '\n') {
          break;
        }
        i += 1;
      }
      segments.push({ text: src.slice(contentStart, i), offset: contentStart });
      i += 1;
      continue;
    }

    if (ch === '`') {
      i += 1;
      let segStart = i;
      while (i < end) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '`') {
          segments.push({ text: src.slice(segStart, i), offset: segStart });
          i += 1;
          break;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          segments.push({ text: src.slice(segStart, i), offset: segStart });
          const exprClose = findMatchingBrace(src, i + 1);
          if (exprClose === -1 || exprClose >= end) {
            i = end;
            break;
          }
          // Recursively collect string literals inside `${ ... }`
          segments.push(...extractStringSegments(src, i + 2, exprClose));
          i = exprClose + 1;
          segStart = i;
          continue;
        }
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  return segments;
}

/**
 * Extracts JSX attribute values for matching attribute names:
 *   attr="literal"  |  attr='literal'  |  attr={expression}
 */
function extractJsxAttributes(src, attrNameRe) {
  const results = [];
  const re = new RegExp(
    `(?<![A-Za-z0-9_$.-])(${attrNameRe.source})\\s*=\\s*(["'{])`,
    'g',
  );

  // Build ranges of string/template literals so we ignore attribute-like text inside strings.
  const stringRanges = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      const start = i;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q || src[i] === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      stringRanges.push([start, i]);
      continue;
    }
    if (ch === '`') {
      const start = i;
      i = skipTemplateLiteral(src, i, false);
      stringRanges.push([start, i]);
      continue;
    }
    i += 1;
  }

  function isInsideString(idx) {
    let lo = 0;
    let hi = stringRanges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [s, e] = stringRanges[mid];
      if (idx < s) hi = mid - 1;
      else if (idx >= e) lo = mid + 1;
      else return true;
    }
    return false;
  }

  let m;
  while ((m = re.exec(src)) !== null) {
    if (isInsideString(m.index)) continue;
    const name = m[1];
    const delim = m[2];
    const delimIdx = m.index + m[0].length - 1;

    if (delim === '"' || delim === "'") {
      let j = delimIdx + 1;
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === delim) break;
        j += 1;
      }
      results.push({
        name,
        kind: 'string',
        start: delimIdx + 1,
        end: j,
        raw: src.slice(delimIdx + 1, j),
      });
    } else if (delim === '{') {
      const closeIdx = findMatchingBrace(src, delimIdx);
      if (closeIdx === -1) continue;
      results.push({
        name,
        kind: 'expr',
        start: delimIdx + 1,
        end: closeIdx,
        raw: src.slice(delimIdx + 1, closeIdx),
      });
    }
  }

  return results;
}

/**
 * Splits a JS object literal body (between `{` and `}`) into top-level `key: value` entries.
 */
function parseObjectProperties(src, bodyStart, bodyEnd) {
  const entries = [];
  let i = bodyStart;
  let itemStart = bodyStart;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  function flush(itemEnd) {
    let s = itemStart;
    while (s < itemEnd && /\s/.test(src[s])) s += 1;
    let e = itemEnd;
    while (e > s && /\s/.test(src[e - 1])) e -= 1;
    if (s >= e) return;
    if (src.slice(s, s + 3) === '...') return; // spread element

    // Find the top-level `:` separating key from value
    let colonIdx = -1;
    let k = s;
    while (k < e) {
      const ch = src[k];
      if (ch === "'" || ch === '"') {
        const q = ch;
        k += 1;
        while (k < e) {
          if (src[k] === '\\') {
            k += 2;
            continue;
          }
          if (src[k] === q) {
            k += 1;
            break;
          }
          k += 1;
        }
        continue;
      }
      if (ch === ':') {
        colonIdx = k;
        break;
      }
      if (ch === '(' || ch === '{' || ch === '[') break;
      k += 1;
    }
    if (colonIdx === -1) return;

    const rawKey = src.slice(s, colonIdx).trim();
    const key = rawKey.replace(/^['"`]|['"`]$/g, '');
    let valStart = colonIdx + 1;
    while (valStart < e && /\s/.test(src[valStart])) valStart += 1;
    const rawValue = src.slice(valStart, e).trim();

    entries.push({
      key,
      keyOffset: s,
      rawValue,
      valueOffset: valStart,
    });
  }

  while (i < bodyEnd) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < bodyEnd) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q || src[i] === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(src, i, false);
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      flush(i);
      itemStart = i + 1;
    }
    i += 1;
  }
  flush(bodyEnd);
  return entries;
}

/**
 * Unwraps a static string literal (`'...'`, `"..."`, or `` `...` `` with no `${`).
 * Returns `{ value, offset }` or `null` if the expression is dynamic.
 */
function unwrapStaticString(rawValue, valueOffset) {
  if (rawValue.length < 2) return null;
  const first = rawValue[0];
  const last = rawValue[rawValue.length - 1];
  if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
    // Ensure there isn't a concatenation like `'12px' + extra`
    let i = 1;
    while (i < rawValue.length - 1) {
      if (rawValue[i] === '\\') {
        i += 2;
        continue;
      }
      if (rawValue[i] === first) return null;
      i += 1;
    }
    return { value: rawValue.slice(1, -1), offset: valueOffset + 1 };
  }
  if (first === '`' && last === '`') {
    const inner = rawValue.slice(1, -1);
    if (inner.includes('${') || inner.includes('`')) return null;
    return { value: inner, offset: valueOffset + 1 };
  }
  return null;
}

function findRawColorsInText(text) {
  const matches = [];
  const sanitized = text.replace(URL_FRAGMENT_RE, (m) => ' '.repeat(m.length));

  RAW_HEX_RE.lastIndex = 0;
  let m;
  while ((m = RAW_HEX_RE.exec(sanitized)) !== null) {
    matches.push({ value: m[0], index: m.index });
  }

  RAW_COLOR_FN_RE.lastIndex = 0;
  while ((m = RAW_COLOR_FN_RE.exec(sanitized)) !== null) {
    matches.push({ value: m[0].trim(), index: m.index });
  }

  return matches;
}

function pxHintForProperty(prop) {
  if (FONT_SIZE_PROPS.has(prop)) {
    return 'use a typography token from web/src/styles/theme.css (e.g. var(--text-body), var(--text-caption)) or a semantic CSS class';
  }
  if (RADIUS_PROPS.has(prop)) {
    return 'use a radius token from web/src/styles/theme.css (e.g. var(--radius-s), var(--radius-m)) or a semantic CSS class';
  }
  return 'use a spacing token from web/src/styles/theme.css (e.g. var(--space-8), var(--space-12)) or a semantic CSS class';
}

/**
 * Scans a single TypeScript / TSX file's source code for Tone UI design-token violations.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanTsxSource(filePath, content) {
  const normalizedFile = toPosix(filePath);
  const masked = maskComments(content);
  const lineStarts = buildLineStarts(content);
  const violations = [];
  const seen = new Set();

  function addViolation(rule, offset, message) {
    const line = offsetToLine(lineStarts, offset);
    const dedupKey = `${rule}:${line}:${offset}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    violations.push({ rule, file: normalizedFile, line, message });
  }

  // 1. Inspect JSX `style={...}` attributes
  const styleAttrs = extractJsxAttributes(masked, /style/);
  for (const attr of styleAttrs) {
    if (attr.kind !== 'expr') continue;

    // Raw color check across any string literals inside `style={...}`
    const styleStrings = extractStringSegments(masked, attr.start, attr.end);
    for (const seg of styleStrings) {
      for (const hit of findRawColorsInText(seg.text)) {
        addViolation(
          'no-raw-color-in-tsx',
          seg.offset + hit.index,
          `Hardcoded color "${hit.value}" in JSX style. Fix: replace with a semantic token from web/src/styles/theme.css (e.g. var(--text), var(--surface), var(--accent)).`,
        );
      }
    }

    // Parse object literal properties inside `style={{ ... }}`
    let objStart = attr.start;
    while (objStart < attr.end && /\s/.test(masked[objStart])) objStart += 1;
    if (masked[objStart] !== '{') continue;
    const objEnd = findMatchingBrace(masked, objStart);
    if (objEnd === -1 || objEnd > attr.end) continue;

    const props = parseObjectProperties(masked, objStart + 1, objEnd);
    for (const prop of props) {
      const { key, rawValue, valueOffset } = prop;

      // Skip CSS custom property declarations (`'--col-width': ...`) for length/opacity checks
      if (key.startsWith('--')) continue;

      // Rule 2: no-hardcoded-px-in-style
      if (
        FONT_SIZE_PROPS.has(key) ||
        RADIUS_PROPS.has(key) ||
        SPACING_PROPS.has(key)
      ) {
        if (STATIC_NUMBER_RE.test(rawValue)) {
          const num = Number(rawValue);
          if (Number.isFinite(num) && num !== 0) {
            addViolation(
              'no-hardcoded-px-in-style',
              valueOffset,
              `Hardcoded numeric ${key} (${rawValue}) in JSX style. Fix: ${pxHintForProperty(key)}.`,
            );
          }
        } else {
          const unwrapped = unwrapStaticString(rawValue, valueOffset);
          if (unwrapped) {
            STATIC_LENGTH_RE.lastIndex = 0;
            let lm;
            while ((lm = STATIC_LENGTH_RE.exec(unwrapped.value)) !== null) {
              if (Number(lm[1]) === 0) continue;
              addViolation(
                'no-hardcoded-px-in-style',
                unwrapped.offset + lm.index,
                `Hardcoded ${key} value "${lm[0]}" in JSX style. Fix: ${pxHintForProperty(key)}.`,
              );
              break;
            }
          }
        }
      }

      // Rule 3: no-transition-all-in-tsx (style property)
      if (key === 'transition' || key === 'transitionProperty') {
        const unwrapped = unwrapStaticString(rawValue, valueOffset);
        if (unwrapped && TRANSITION_ALL_VALUE_RE.test(unwrapped.value)) {
          addViolation(
            'no-transition-all-in-tsx',
            unwrapped.offset,
            `"${key}: '${unwrapped.value}'" animates all properties. Fix: list explicit animatable properties using motion tokens from web/src/styles/theme.css (e.g. "background-color var(--hover), color var(--hover)").`,
          );
        }
      }

      // Rule 4: no-opacity-text-graying (style property)
      if (key === 'opacity') {
        let numVal = NaN;
        if (STATIC_NUMBER_RE.test(rawValue)) {
          numVal = Number(rawValue);
        } else {
          const unwrapped = unwrapStaticString(rawValue, valueOffset);
          if (unwrapped && STATIC_NUMBER_RE.test(unwrapped.value.trim())) {
            numVal = Number(unwrapped.value.trim());
          }
        }
        if (Number.isFinite(numVal) && numVal > 0 && numVal < 1) {
          addViolation(
            'no-opacity-text-graying',
            valueOffset,
            `Fractional "opacity: ${rawValue}" graying in JSX style violates Tone UI Rule 11. Fix: use a semantic ink token from web/src/styles/theme.css (e.g. var(--secondary) or var(--tertiary)) instead of dimming with opacity.`,
          );
        }
      }
    }
  }

  // 2. Inspect JSX `className` attributes
  const classAttrs = extractJsxAttributes(masked, /className/);
  for (const attr of classAttrs) {
    const segments =
      attr.kind === 'string'
        ? [{ text: attr.raw, offset: attr.start }]
        : extractStringSegments(masked, attr.start, attr.end);

    for (const seg of segments) {
      // Rule 1: Tailwind-like arbitrary or palette color classes
      TAILWIND_ARBITRARY_COLOR_RE.lastIndex = 0;
      let cm;
      while ((cm = TAILWIND_ARBITRARY_COLOR_RE.exec(seg.text)) !== null) {
        addViolation(
          'no-raw-color-in-tsx',
          seg.offset + cm.index,
          `Hardcoded color class "${cm[0]}" in className. Fix: define a semantic CSS class using color tokens from web/src/styles/theme.css.`,
        );
      }

      TAILWIND_PALETTE_COLOR_RE.lastIndex = 0;
      while ((cm = TAILWIND_PALETTE_COLOR_RE.exec(seg.text)) !== null) {
        addViolation(
          'no-raw-color-in-tsx',
          seg.offset + cm.index,
          `Raw palette color class "${cm[0]}" in className. Fix: define a semantic CSS class using color tokens from web/src/styles/theme.css.`,
        );
      }

      // Rule 4: opacity-50 / opacity-60 / opacity-[0.5] graying classes
      OPACITY_CLASS_RE.lastIndex = 0;
      while ((cm = OPACITY_CLASS_RE.exec(seg.text)) !== null) {
        addViolation(
          'no-opacity-text-graying',
          seg.offset + cm.index,
          `Opacity graying class "${cm[0]}" violates Tone UI Rule 11. Fix: use semantic ink tokens from web/src/styles/theme.css (e.g. var(--secondary) or var(--tertiary)) instead of opacity dimming.`,
        );
      }
    }
  }

  // 3. Inspect SVG color attributes (`fill`, `stroke`, `stopColor`, `floodColor`)
  const svgColorAttrs = extractJsxAttributes(
    masked,
    /fill|stroke|stopColor|floodColor/,
  );
  for (const attr of svgColorAttrs) {
    const segments =
      attr.kind === 'string'
        ? [{ text: attr.raw, offset: attr.start }]
        : extractStringSegments(masked, attr.start, attr.end);

    for (const seg of segments) {
      for (const hit of findRawColorsInText(seg.text)) {
        addViolation(
          'no-raw-color-in-tsx',
          seg.offset + hit.index,
          `Hardcoded SVG ${attr.name} color "${hit.value}". Fix: use "currentColor" or a CSS token from web/src/styles/theme.css (e.g. var(--text), var(--accent)).`,
        );
      }
    }
  }

  // 4. Inspect all TSX string/template literals for `transition-all` or `transition: all`
  const allStrings = extractStringSegments(masked);
  for (const seg of allStrings) {
    TRANSITION_ALL_CLASS_RE.lastIndex = 0;
    let tm;
    while ((tm = TRANSITION_ALL_CLASS_RE.exec(seg.text)) !== null) {
      addViolation(
        'no-transition-all-in-tsx',
        seg.offset + tm.index,
        `"transition-all" is forbidden in TSX. Fix: transition explicit properties using motion tokens from web/src/styles/theme.css (e.g. var(--hover), var(--fade)).`,
      );
    }

    TRANSITION_ALL_CSS_RE.lastIndex = 0;
    while ((tm = TRANSITION_ALL_CSS_RE.exec(seg.text)) !== null) {
      addViolation(
        'no-transition-all-in-tsx',
        seg.offset + tm.index,
        `"${tm[0]}" is forbidden in TSX. Fix: list explicit animatable properties using motion tokens from web/src/styles/theme.css (e.g. "transition: background-color var(--hover)").`,
      );
    }
  }

  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

function collectTsxFiles(rootDir) {
  const files = [];
  const stat = fs.statSync(rootDir);
  if (stat.isFile()) {
    return /\.(ts|tsx)$/.test(rootDir) && !rootDir.endsWith('.d.ts')
      ? [rootDir]
      : [];
  }

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx)$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
      ) {
        files.push(full);
      }
    }
  }

  walk(rootDir);
  return files;
}

/**
 * Recursively scans all `.ts` and `.tsx` files under `rootDir`.
 *
 * @param {string} rootDir
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanDirectory(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const files = collectTsxFiles(resolvedRoot);
  const violations = [];

  for (const fullPath of files) {
    const content = fs.readFileSync(fullPath, 'utf8');
    const relPath = toPosix(path.relative(process.cwd(), fullPath) || fullPath);
    violations.push(...scanTsxSource(relPath, content));
  }

  return violations;
}

function main() {
  const defaultRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src',
  );
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;
  const started = performance.now();
  const files = collectTsxFiles(targetDir);
  const violations = scanDirectory(targetDir);
  const elapsedMs = Math.round(performance.now() - started);

  if (violations.length === 0) {
    console.log(
      `design-values-tsx: PASS (${files.length} files, 0 violations, ${elapsedMs}ms)`,
    );
    return;
  }

  for (const v of violations) {
    console.error(`[${v.rule}] ${v.file}:${v.line} — ${v.message}`);
  }
  console.error(
    `\ndesign-values-tsx: FAIL (${violations.length} violation(s) across ${files.length} files, ${elapsedMs}ms)`,
  );
  process.exit(1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;

if (isMain) {
  main();
}
