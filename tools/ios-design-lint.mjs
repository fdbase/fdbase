#!/usr/bin/env node
/**
 * Compile-free SwiftUI design-token & Live Activity `.timer.fixedSize()` linter.
 *
 * Rules:
 *   1. `ios-timer-fixed-size`: Blocks `.fixedSize(...)` applied to `Text(..., style: .timer)`
 *      (causes iOS Lock Screen Live Activity black-card crashes) as well as bare `.fixedSize()`.
 *   2. `ios-token-literal`: Flags magic numeric literals in `.padding(N)`, `spacing: N`,
 *      and `cornerRadius: N` that map directly to Tone UI tokens (`ToneSpace.*` / `ToneRadius.*`).
 *      Supports `--fix` to rewrite mapped literals and insert `import ToneUI` when missing.
 *
 * Usage:
 *   node tools/ios-design-lint.mjs [--fix] [--json] [paths...]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export const SPACE_TOKEN_MAP = Object.freeze({
  2: 'ToneSpace.xxs',
  4: 'ToneSpace.xs',
  6: 'ToneSpace.xs2',
  8: 'ToneSpace.sm',
  12: 'ToneSpace.md',
  16: 'ToneSpace.lg',
  20: 'ToneSpace.xl',
  24: 'ToneSpace.xxl',
  32: 'ToneSpace.xxxl',
});

export const RADIUS_TOKEN_MAP = Object.freeze({
  6: 'ToneRadius.sm',
  10: 'ToneRadius.md',
  16: 'ToneRadius.lg',
  22: 'ToneRadius.xl',
});

const TIMER_TEXT_RE = /\bText\s*\([^)]*\bstyle\s*:\s*\.timer\b/;
const FIXED_SIZE_ANY_RE = /\.fixedSize\s*\([^)]*\)/;
const BARE_FIXED_SIZE_RE = /\.fixedSize\s*\(\s*\)/;
const PADDING_LITERAL_RE = /\.padding\(\s*(\d+)\s*\)/g;
const SPACING_LITERAL_RE = /\bspacing\s*:\s*(\d+)\b/g;
const RADIUS_LITERAL_RE = /\bcornerRadius\s*:\s*(\d+)\b/g;

function stripSwiftLineComment(line) {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Lints a single Swift source string and optionally returns auto-fixed content.
 */
export function lintSwiftSource(relPath, content, { fix = false, checkTokenLiterals = true } = {}) {
  const lines = content.split(/\r?\n/);
  const findings = [];
  let fixedLines = fix ? [...lines] : null;
  let modified = false;
  let inBlockComment = false;
  let timerChainCountdown = 0;

  for (let i = 0; i < lines.length; i++) {
    let raw = lines[i];
    let trimmed = raw.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }

    const code = stripSwiftLineComment(raw);
    const trimmedCode = code.trim();
    if (!trimmedCode) {
      timerChainCountdown = 0;
      continue;
    }

    // Track `Text(..., style: .timer)` modifier chains (up to 6 chained modifier lines).
    if (TIMER_TEXT_RE.test(code)) {
      timerChainCountdown = 6;
    } else if (timerChainCountdown > 0) {
      if (trimmedCode.startsWith('.')) {
        timerChainCountdown -= 1;
      } else {
        timerChainCountdown = 0;
      }
    }

    if (timerChainCountdown > 0 && FIXED_SIZE_ANY_RE.test(code)) {
      findings.push({
        rule: 'ios-timer-fixed-size',
        file: relPath,
        line: i + 1,
        message:
          'Forbidden `.fixedSize(...)` on `Text(..., style: .timer)` (causes iOS Lock Screen Live Activity black-card crash). Fix: remove `.fixedSize(...)` and constrain width with `.frame(...)` or `.monospacedDigit()`.',
      });
    } else if (BARE_FIXED_SIZE_RE.test(code)) {
      findings.push({
        rule: 'ios-bare-fixed-size',
        file: relPath,
        line: i + 1,
        message:
          'Bare `.fixedSize()` risks horizontal text overflow. Fix: use `.lineLimit(...)` or `.fixedSize(horizontal: false, vertical: true)`.',
      });
    }

    if (checkTokenLiterals) {
      let nextLine = raw;
      const checkAndReplace = (re, map, label, renderReplacement) => {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(code)) !== null) {
          const val = Number(m[1]);
          const token = map[val];
          if (!token) continue;
          findings.push({
            rule: 'ios-token-literal',
            file: relPath,
            line: i + 1,
            token,
            message: `Raw ${label} literal "${val}" maps to design token "${token}". Fix: run "node tools/ios-design-lint.mjs --fix" or replace with ${token}.`,
          });
          if (fix) {
            nextLine = nextLine.replace(m[0], renderReplacement(token));
            modified = true;
          }
        }
      };

      checkAndReplace(PADDING_LITERAL_RE, SPACE_TOKEN_MAP, 'padding', (t) => `.padding(${t})`);
      checkAndReplace(SPACING_LITERAL_RE, SPACE_TOKEN_MAP, 'spacing', (t) => `spacing: ${t}`);
      checkAndReplace(RADIUS_LITERAL_RE, RADIUS_TOKEN_MAP, 'cornerRadius', (t) => `cornerRadius: ${t}`);

      if (fix && fixedLines) {
        fixedLines[i] = nextLine;
      }
    }
  }

  let fixedContent = content;
  if (fix && modified && fixedLines) {
    fixedContent = fixedLines.join('\n');
    if (!/^\s*import\s+ToneUI\b/m.test(fixedContent) && !relPath.includes('/ToneUI/')) {
      const importMatch = /^(\s*import\s+SwiftUI\b[^\n]*\n)/m.exec(fixedContent);
      if (importMatch) {
        fixedContent = fixedContent.replace(importMatch[1], `${importMatch[1]}import ToneUI\n`);
      } else {
        fixedContent = `import ToneUI\n${fixedContent}`;
      }
    }
  }

  return { findings, modified, fixedContent };
}

function collectSwiftFiles(rootDir, targets) {
  const results = [];
  const defaultRoots = [
    path.join(rootDir, 'apps/ios/Sources'),
    path.join(rootDir, 'apps/ios/Extensions'),
  ];
  const scanRoots = targets.length > 0 ? targets.map((t) => path.resolve(rootDir, t)) : defaultRoots;

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const stat = fs.statSync(dir);
    if (stat.isFile()) {
      if (dir.endsWith('.swift')) results.push(dir);
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'Generated') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.swift')) results.push(full);
    }
  }

  for (const r of scanRoots) walk(r);
  return results.sort();
}

export function runIosDesignLint({
  rootDir = REPO_ROOT,
  targets = [],
  fix = false,
  checkTokenLiterals = true,
} = {}) {
  const files = collectSwiftFiles(rootDir, targets);
  const findings = [];
  const fixedFiles = [];

  for (const fullPath of files) {
    const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
    const content = fs.readFileSync(fullPath, 'utf8');
    const res = lintSwiftSource(relPath, content, { fix, checkTokenLiterals });
    findings.push(...res.findings);
    if (fix && res.modified) {
      fs.writeFileSync(fullPath, res.fixedContent, 'utf8');
      fixedFiles.push(relPath);
    }
  }

  return { filesChecked: files.length, findings, fixedFiles };
}

function main() {
  const argv = process.argv.slice(2);
  let fix = false;
  let json = false;
  let timerOnly = false;
  const targets = [];

  for (const arg of argv) {
    if (arg === '--fix') fix = true;
    else if (arg === '--json') json = true;
    else if (arg === '--timer-only') timerOnly = true;
    else if (!arg.startsWith('-')) targets.push(arg);
  }

  const result = runIosDesignLint({
    rootDir: process.cwd(),
    targets,
    fix,
    checkTokenLiterals: !timerOnly,
  });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.findings.length === 0) {
    console.log(`ios-design-lint: ok (${result.filesChecked} Swift files checked)`);
  } else {
    for (const f of result.findings) {
      console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
    }
    if (fix && result.fixedFiles.length > 0) {
      console.log(`ios-design-lint: auto-fixed ${result.fixedFiles.length} file(s).`);
    }
  }

  const remainingErrors = fix
    ? result.findings.filter((f) => f.rule !== 'ios-token-literal')
    : result.findings;
  if (remainingErrors.length > 0) {
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) main();
