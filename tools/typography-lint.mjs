/**
 * Deterministic typography guardrail: rejects hardcoded pixel UI font sizes
 * in NSH (`text-[Npx]`) and Web (`font-size: Npx` outside `theme.css`) so
 * every UI surface scales cleanly with the user's dynamic `uiFontSize` setting.
 */
import path from 'node:path';

const NSH_HARDCODED_FONT_SIZE_RE = /\btext-\[\d+(?:\.\d+)?px\]/g;
const WEB_HARDCODED_FONT_SIZE_RE = /\bfont-size\s*:\s*\d+(?:\.\d+)?px\b/gi;

function toPosix(p) {
  return p.split(path.sep).join('/');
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
