/**
 * Deterministic typography guardrails:
 * 1. `no-hardcoded-font-size`: rejects hardcoded pixel UI font sizes in NSH (`text-[Npx]`)
 *    and Web (`font-size: Npx` outside `theme.css`) so every UI surface scales cleanly with
 *    the user's dynamic `uiFontSize` setting.
 * 2. `no-nsh-font-semibold`: rejects `font-semibold` across NSH UI chrome (`apps/NSH/src/**`,
 *    excluding tests and pure Markdown/rich-text prose theme files) per the Strict Two-Tier
 *    UI Weight System (`docs/design/visual-language.md`).
 * 3. `no-nsh-font-bold`: rejects `font-bold` in NSH UI chrome (`apps/NSH/src/**`, excluding tests).
 * 4. `no-nsh-tertiary-weighted`: rejects combining `text-ink-tertiary` with `font-medium`,
 *    `font-semibold`, or `font-bold` on the same element in NSH UI chrome.
 * 5. `no-nsh-xs-semibold`: rejects combining `text-xs` with `font-semibold` or `font-bold`
 *    on the same element in NSH UI chrome.
 */
import path from 'node:path';

const NSH_HARDCODED_FONT_SIZE_RE = /\btext-\[\d+(?:\.\d+)?px\]/g;
const WEB_HARDCODED_FONT_SIZE_RE = /\bfont-size\s*:\s*\d+(?:\.\d+)?px\b/gi;

const NSH_FONT_SEMIBOLD_RE = /(?<![\w-])font-semibold(?![\w-])/;
const NSH_FONT_BOLD_RE = /(?<![\w-])font-bold(?![\w-])/;
const NSH_TERTIARY_INK_RE = /(?<![:\w-])text-ink-tertiary(?:\/\d+)?(?![\w-])/;
const NSH_WEIGHTED_RE = /(?<![:\w-])font-(?:medium|semibold|bold)(?![\w-])/;
const NSH_TEXT_XS_RE = /(?<![:\w-])text-xs(?![\w-])/;
const NSH_HEAVY_WEIGHT_RE = /(?<![:\w-])font-(?:semibold|bold)(?![\w-])/;

/**
 * Pure Markdown / rich-text prose theme files that intentionally map document headings
 * and bold marks to `font-semibold` (zero UI chrome).
 */
const NSH_PROSE_FONT_SEMIBOLD_ALLOWLIST = new Set([
  'apps/NSH/src/ui/markdownPreset.ts',
  'apps/NSH/src/views/pages/pagesEditorTheme.ts',
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isTestFile(p) {
  return (
    p.includes('/tests/') ||
    p.startsWith('tests/') ||
    /\.test\.[cm]?[jt]sx?$/.test(p) ||
    /\.spec\.[cm]?[jt]sx?$/.test(p)
  );
}

function hasDisableNextLine(lines, lineNum, ruleName) {
  const idx = lineNum - 2;
  if (idx < 0 || idx >= lines.length) return false;
  const prev = lines[idx];
  return (
    prev.includes('repo-lint-disable-next-line') &&
    prev.includes(ruleName)
  );
}

export function checkNoHardcodedFontSize(relPath, content) {
  const p = toPosix(relPath);
  const isNsh = p.startsWith('apps/NSH/src/') && /\.(ts|tsx)$/.test(p);
  const isWeb =
    p.startsWith('apps/web/src/') &&
    /\.(css|ts|tsx)$/.test(p) &&
    p !== 'apps/web/src/styles/theme.css';

  if (!isNsh && !isWeb) return [];

  const findings = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    const lineNum = i + 1;
    if (hasDisableNextLine(lines, lineNum, 'no-hardcoded-font-size')) continue;

    if (isNsh) {
      NSH_HARDCODED_FONT_SIZE_RE.lastIndex = 0;
      let m;
      while ((m = NSH_HARDCODED_FONT_SIZE_RE.exec(line)) !== null) {
        findings.push({
          rule: 'no-hardcoded-font-size',
          file: p,
          line: lineNum,
          message: `Hardcoded UI font size "${m[0]}" is forbidden in apps/NSH/src/**. Fix: use scalable semantic tokens (text-xs..text-3xl) driven by apps/NSH/src/lib/typography.ts & apps/NSH/theme.json.`,
        });
      }
    }

    if (isWeb) {
      WEB_HARDCODED_FONT_SIZE_RE.lastIndex = 0;
      let m;
      while ((m = WEB_HARDCODED_FONT_SIZE_RE.exec(line)) !== null) {
        findings.push({
          rule: 'no-hardcoded-font-size',
          file: p,
          line: lineNum,
          message: `Hardcoded UI "${m[0]}" is forbidden outside apps/web/src/styles/theme.css. Fix: use scalable CSS typography tokens (var(--text-caption), var(--text-callout), var(--text-body), var(--text-title3)..var(--text-display)) from apps/web/src/styles/theme.css.`,
        });
      }
    }
  }

  return findings;
}

/**
 * Extracts string-literal and template-literal class candidates from TS/TSX source,
 * keeping line numbers accurate and respecting ternary branches inside `${...}` so
 * mutually exclusive branches (e.g. `active ? "font-medium text-foreground" : "text-ink-tertiary"`)
 * never produce false positives while combined static+dynamic classes
 * (e.g. `` `text-sm font-medium ${disabled ? "text-ink-tertiary" : "text-foreground"}` ``)
 * are reliably caught.
 *
 * @returns {Array<{ line: number, endLine: number, candidates: string[] }>}
 */
function extractClassExpressions(content) {
  const results = [];
  const len = content.length;
  let i = 0;
  let line = 1;

  function readQuoted(quote) {
    const startIdx = i;
    const startLine = line;
    let buf = '';
    i += 1; // skip opening quote
    while (i < len) {
      const ch = content[i];
      if (ch === '\\') {
        if (i + 1 < len) {
          if (content[i + 1] === '\n') {
            line += 1;
            i += 2;
            continue;
          }
          buf += content[i + 1];
          i += 2;
          continue;
        }
      }
      if (ch === '\n') {
        // JS/TS quoted strings cannot contain unescaped newlines; this was a stray
        // apostrophe/quote in JSX text content (e.g. `don't`). Rewind past it safely.
        i = startIdx + 1;
        line = startLine;
        return null;
      }
      if (ch === quote) {
        i += 1;
        return { text: buf, startLine, endLine: line };
      }
      buf += ch;
      i += 1;
    }
    i = startIdx + 1;
    line = startLine;
    return null;
  }

  function skipLineComment() {
    while (i < len && content[i] !== '\n') i += 1;
  }

  function skipBlockComment() {
    i += 2;
    while (i < len) {
      if (content[i] === '\n') line += 1;
      if (content[i] === '*' && content[i + 1] === '/') {
        i += 2;
        return;
      }
      i += 1;
    }
  }

  /**
   * Skips a JS/TS regex literal `/pattern/flags` (which must end on the same line)
   * so backticks or quotes inside `/```/` or `/[;|`<>]/` never desync template parsing.
   */
  function trySkipRegexLiteral() {
    // Look backwards past spaces/tabs to see if `/` can start a regex literal (not division or JSX closing tag)
    let prevIdx = i - 1;
    while (prevIdx >= 0 && (content[prevIdx] === ' ' || content[prevIdx] === '\t')) {
      prevIdx -= 1;
    }
    const prev = prevIdx >= 0 ? content[prevIdx] : '';
    if (prev && /[A-Za-z0-9_$)\]<]/.test(prev)) {
      // Check if preceded by keyword like `return /.../` or `case /.../`
      let wordStart = prevIdx;
      while (wordStart > 0 && /[A-Za-z0-9_$]/.test(content[wordStart - 1])) wordStart -= 1;
      const word = content.slice(wordStart, prevIdx + 1);
      if (!['return', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'throw', 'else', 'do'].includes(word)) {
        return false;
      }
    }
    let j = i + 1;
    let inCharClass = false;
    while (j < len) {
      const c = content[j];
      if (c === '\n' || c === '\r') return false; // regex literals cannot span lines
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '[') inCharClass = true;
      else if (c === ']') inCharClass = false;
      else if (c === '/' && !inCharClass) {
        j += 1;
        while (j < len && /[a-z]/i.test(content[j])) j += 1;
        i = j;
        return true;
      }
      j += 1;
    }
    return false;
  }

  function readTemplateLiteral() {
    const startLine = line;
    const staticParts = [];
    /** @type {string[][]} */
    const exprGroups = [];
    let buf = '';
    i += 1; // skip opening `

    while (i < len) {
      const ch = content[i];
      if (ch === '\\') {
        if (i + 1 < len) {
          if (content[i + 1] === '\n') line += 1;
          buf += content[i + 1];
          i += 2;
          continue;
        }
      }
      if (ch === '`') {
        staticParts.push(buf);
        i += 1;
        break;
      }
      if (ch === '$' && content[i + 1] === '{') {
        staticParts.push(buf);
        buf = '';
        i += 2; // skip ${
        let depth = 1;
        const innerStrings = [];
        while (i < len && depth > 0) {
          const c = content[i];
          if (c === '/' && content[i + 1] === '/') {
            skipLineComment();
            continue;
          }
          if (c === '/' && content[i + 1] === '*') {
            skipBlockComment();
            continue;
          }
          if (c === '"' || c === "'") {
            const q = readQuoted(c);
            if (q) innerStrings.push(q.text);
            continue;
          }
          if (c === '`') {
            const nested = readTemplateLiteral();
            innerStrings.push(...nested.candidates);
            continue;
          }
          if (c === '{') depth += 1;
          else if (c === '}') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          } else if (c === '\n') {
            line += 1;
          }
          i += 1;
        }
        if (innerStrings.length > 0) {
          exprGroups.push(innerStrings);
        }
        continue;
      }
      if (ch === '\n') line += 1;
      buf += ch;
      i += 1;
    }

    const staticCombined = staticParts.join(' ');
    const candidates = [];
    if (exprGroups.length === 0) {
      candidates.push(staticCombined);
    } else {
      // Combine static part with dynamic branches. Expand full Cartesian product when small,
      // otherwise test static + each branch individually so runtime stays strictly linear.
      let totalCombos = 1;
      for (const g of exprGroups) totalCombos *= g.length;
      if (exprGroups.length <= 4 && totalCombos <= 16) {
        let acc = [staticCombined];
        for (const g of exprGroups) {
          const next = [];
          for (const prefix of acc) {
            for (const branch of g) {
              next.push(`${prefix} ${branch}`);
            }
          }
          acc = next;
        }
        candidates.push(...acc);
      } else {
        candidates.push(staticCombined);
        for (const g of exprGroups) {
          for (const branch of g) {
            candidates.push(`${staticCombined} ${branch}`);
          }
        }
      }
    }

    return { startLine, endLine: line, candidates };
  }

  while (i < len) {
    const ch = content[i];
    if (ch === '/' && content[i + 1] === '/') {
      skipLineComment();
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      skipBlockComment();
      continue;
    }
    if (ch === '/' && trySkipRegexLiteral()) {
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = readQuoted(ch);
      if (q) results.push({ line: q.startLine, endLine: q.endLine, candidates: [q.text] });
      continue;
    }
    if (ch === '`') {
      const tpl = readTemplateLiteral();
      results.push({ line: tpl.startLine, endLine: tpl.endLine, candidates: tpl.candidates });
      continue;
    }
    if (ch === '\n') line += 1;
    i += 1;
  }

  return results;
}

function isDisabledForSpan(lines, startLine, endLine, ruleName) {
  if (hasDisableNextLine(lines, startLine, ruleName)) return true;
  for (let ln = startLine + 1; ln <= endLine; ln++) {
    if (hasDisableNextLine(lines, ln, ruleName)) return true;
  }
  return false;
}

/**
 * Enforces deterministic NSH UI font-weight guardrails (Strict Two-Tier UI Weight System):
 *  - `no-nsh-font-semibold`: forbids `font-semibold` in `apps/NSH/src/**` UI chrome
 *    (pure Markdown/rich-text prose theme files are allowlisted; one-off prose blocks use
 *    `// repo-lint-disable-next-line no-nsh-font-semibold -- <reason>`)
 *  - `no-nsh-font-bold`: forbids `font-bold` in `apps/NSH/src/**` UI chrome
 *  - `no-nsh-tertiary-weighted`: forbids `text-ink-tertiary` + `font-medium|semibold|bold` on the same element
 *  - `no-nsh-xs-semibold`: forbids `text-xs` + `font-semibold|bold` on the same element
 */
export function checkNshFontWeightGuardrails(relPath, content) {
  const p = toPosix(relPath);
  if (!p.startsWith('apps/NSH/src/') || !/\.(ts|tsx)$/.test(p)) return [];
  if (isTestFile(p)) return [];
  if (p.startsWith('apps/NSH/src/lib/i18n/')) return [];

  const allowProseSemibold = NSH_PROSE_FONT_SEMIBOLD_ALLOWLIST.has(p);
  const lines = content.split(/\r?\n/);
  const expressions = extractClassExpressions(content);
  const findings = [];
  const emittedKeys = new Set();

  function emit(rule, lineNum, message) {
    const key = `${rule}:${lineNum}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    findings.push({ rule, file: p, line: lineNum, message });
  }

  for (const expr of expressions) {
    let hitSemibold = false;
    let hitBold = false;
    let hitTertiaryWeighted = false;
    let hitXsSemibold = false;

    for (const candidate of expr.candidates) {
      if (!allowProseSemibold && !hitSemibold && NSH_FONT_SEMIBOLD_RE.test(candidate)) {
        hitSemibold = true;
      }
      if (!hitBold && NSH_FONT_BOLD_RE.test(candidate)) {
        hitBold = true;
      }
      if (
        !hitTertiaryWeighted &&
        NSH_TERTIARY_INK_RE.test(candidate) &&
        NSH_WEIGHTED_RE.test(candidate)
      ) {
        hitTertiaryWeighted = true;
      }
      if (
        !hitXsSemibold &&
        NSH_TEXT_XS_RE.test(candidate) &&
        NSH_HEAVY_WEIGHT_RE.test(candidate)
      ) {
        hitXsSemibold = true;
      }
    }

    if (
      hitSemibold &&
      !isDisabledForSpan(lines, expr.line, expr.endLine, 'no-nsh-font-semibold')
    ) {
      emit(
        'no-nsh-font-semibold',
        expr.line,
        `"font-semibold" is forbidden in NSH UI chrome (Strict Two-Tier UI Weight System: Regular 400 + Medium 500 only). Fix: downgrade to "font-medium" (titles, section headings, paired card titles, primary CTA, KPIs) or Regular (omit weight class). Escape hatch for document prose: // repo-lint-disable-next-line no-nsh-font-semibold -- <reason>.`,
      );
    }

    if (hitBold && !isDisabledForSpan(lines, expr.line, expr.endLine, 'no-nsh-font-bold')) {
      emit(
        'no-nsh-font-bold',
        expr.line,
        `"font-bold" is forbidden in NSH UI chrome (Strict Two-Tier UI Weight System: Regular 400 + Medium 500 only). Fix: downgrade to "font-medium" (titles, section headings, primary CTA, KPIs) or Regular (omit weight class). Escape hatch: // repo-lint-disable-next-line no-nsh-font-bold -- <reason>.`,
      );
    }

    if (
      hitTertiaryWeighted &&
      !isDisabledForSpan(lines, expr.line, expr.endLine, 'no-nsh-tertiary-weighted')
    ) {
      emit(
        'no-nsh-tertiary-weighted',
        expr.line,
        `Combining "text-ink-tertiary" with font-medium/font-semibold/font-bold is forbidden in NSH UI chrome. Fix: remove the font-weight class so tertiary metadata/eyebrows stay Regular, or promote the ink token if this is a real heading. Escape hatch: // repo-lint-disable-next-line no-nsh-tertiary-weighted -- <reason>.`,
      );
    }

    if (
      hitXsSemibold &&
      !isDisabledForSpan(lines, expr.line, expr.endLine, 'no-nsh-xs-semibold')
    ) {
      emit(
        'no-nsh-xs-semibold',
        expr.line,
        `Combining "text-xs" with font-semibold/font-bold is forbidden in NSH UI chrome (12px CJK glyphs blur when over-weighted). Fix: remove the weight class for quiet captions/pills or downgrade to "font-medium" only when strictly warranted. Escape hatch: // repo-lint-disable-next-line no-nsh-xs-semibold -- <reason>.`,
      );
    }
  }

  return findings;
}
