#!/usr/bin/env node
/**
 * Monorepo production file-size ratchet for fdbase.
 *
 * Enforces shrink-only baselines (tools/file-size-baselines.json) for pre-existing
 * oversized files and strict per-scope line caps for all new or refactored files:
 *   - server Rust (crates/*\/src, bins/*\/src): <= 900 prod lines (cfg(test) excluded)
 *   - apps/NSH Rust (crates, edge/crates):     <= 900 prod lines (cfg(test) excluded)
 *   - apps/NSH TS/TSX (src):                   <= 600 lines
 *   - apps/web/src TS/TSX:                     <= 400 lines
 *   - plugins Rust:                            <= 900 prod lines (cfg(test) excluded)
 *   - apps/ios/Sources Swift:                  <= 800 lines
 *   - site/src TS/TSX:                         <= 600 lines
 *   - tools JS/MJS/PY:                         <= 900 lines
 *
 * Zero external dependencies — pure Node 20+ ESM.
 *
 * Usage:
 *   node tools/file-size-ratchet.mjs
 *   node tools/file-size-ratchet.mjs --max-lines 900
 *   node tools/file-size-ratchet.mjs --write-baselines
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_PROD_LINES = 900;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BASELINES_FILE = path.join(MODULE_DIR, 'file-size-baselines.json');

/**
 * Vendored third-party upstream Rust sources (ADR-0007 §2) are excluded from the
 * 900-line file-size ratchet. FDBase-authored `src/bridge/` and `src/lib.rs` inside
 * `fdbase-agent-zeroclaw` remain strictly enforced at <= 900 prod lines.
 */
export const VENDORED_UPSTREAM_PREFIXES = Object.freeze([
  'server/crates/fdbase-agent-zeroclaw/src/upstream/',
]);

/**
 * Shrink-only legacy caps for pre-existing >900-line non-T25 server Rust files.
 * STRICTLY ZERO exemptions for fdbase-mod-chat, fdbase-mod-tables, fdbase-mod-kb,
 * or server/crates/fdbase-core/src/gateway*.
 * (server/crates/fdbase-ext/src/wire.rs was removed once refactored <= 900L.)
 */
export const LEGACY_BASELINES = Object.freeze({
  'server/crates/fdbase-platform/src/jobs.rs': 1222,
  'server/crates/fdbase-core/src/auth.rs': 1212,
  'server/crates/fdbase-platform/src/webhooks.rs': 1097,
  'server/crates/fdbase-core/src/oidc.rs': 1096,
  'server/crates/fdbase-ext/src/mcp.rs': 1014,
  'server/crates/fdbase-server/src/routes/tables.rs': 915,
});

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'target',
  '.build',
  'dist',
  'build',
  '.next',
  '.nsh',
  '.cache',
  '.turbo',
  '.vite',
  'coverage',
  'upstream',
  'tests',
  '__tests__',
  'Tests',
  '.git',
  '.worktrees',
]);

const TEST_FILE_RE =
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+(?:\.test|\.spec|-test)\.[A-Za-z0-9]+|[^/]+_test\.rs|[^/]+Tests\.swift)$/;

export const MONOREPO_SCOPES = Object.freeze([
  Object.freeze({ id: 'server-rust', label: 'Server Rust', kind: 'rust', maxLines: 900 }),
  Object.freeze({
    id: 'nsh-rust',
    label: 'NSH Rust',
    kind: 'rust',
    maxLines: 900,
    roots: Object.freeze(['apps/NSH/crates', 'apps/NSH/edge/crates']),
    exts: Object.freeze(['.rs']),
  }),
  Object.freeze({ id: 'nsh-ts', label: 'NSH TS/TSX', kind: 'lines', maxLines: 600, root: 'apps/NSH/src', exts: ['.ts', '.tsx'] }),
  Object.freeze({ id: 'web-ts', label: 'Web TS/TSX', kind: 'lines', maxLines: 400, root: 'apps/web/src', exts: ['.ts', '.tsx'] }),
  Object.freeze({ id: 'plugins-rust', label: 'Plugins Rust', kind: 'rust', maxLines: 900, root: 'plugins', exts: ['.rs'] }),
  Object.freeze({ id: 'ios-swift', label: 'iOS Swift', kind: 'lines', maxLines: 800, root: 'apps/ios/Sources', exts: ['.swift'] }),
  Object.freeze({ id: 'site-ts', label: 'Site TS/TSX', kind: 'lines', maxLines: 600, root: 'site/src', exts: ['.ts', '.tsx'] }),
  Object.freeze({ id: 'tools-scripts', label: 'Tools JS/MJS/PY', kind: 'lines', maxLines: 900, root: 'tools', exts: ['.js', '.mjs', '.py'] }),
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/**
 * Counts non-trailing-blank lines in a generic source file.
 */
export function countLines(content) {
  if (!content) return 0;
  const lines = content.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end -= 1;
  }
  return end;
}

/**
 * Lexical-aware, brace-balanced Rust scanner.
 * Returns normalized tokens with exact [startLine, endLine] (0-indexed) while
 * skipping line comments, nested block comments, normal/byte/raw strings, and
 * char/byte literals (without confusing Rust lifetimes `'a`).
 */
function tokenizeRust(content) {
  const tokens = [];
  const len = content.length;
  let i = 0;
  let line = 0;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < len; k++) {
      if (content[i] === '\n') line += 1;
      i += 1;
    }
  };

  while (i < len) {
    const ch = content[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    // Line comment
    if (ch === '/' && content[i + 1] === '/') {
      while (i < len && content[i] !== '\n') advance();
      continue;
    }

    // Nested block comment /* ... /* ... */ ... */
    if (ch === '/' && content[i + 1] === '*') {
      let depth = 1;
      advance(2);
      while (i < len && depth > 0) {
        if (content[i] === '/' && content[i + 1] === '*') {
          depth += 1;
          advance(2);
        } else if (content[i] === '*' && content[i + 1] === '/') {
          depth -= 1;
          advance(2);
        } else {
          advance();
        }
      }
      continue;
    }

    // Raw string literals: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      ch === 'r' ||
      ((ch === 'b' || ch === 'c') && content[i + 1] === 'r')
    ) {
      const startLine = line;
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && content[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (j < len && content[j] === '"') {
        advance(j - i + 1);
        while (i < len) {
          if (content[i] === '"') {
            let match = true;
            for (let h = 1; h <= hashes; h++) {
              if (content[i + h] !== '#') {
                match = false;
                break;
              }
            }
            if (match) {
              advance(1 + hashes);
              break;
            }
          }
          advance();
        }
        tokens.push({ type: 'lit', text: '""', startLine, endLine: line });
        continue;
      }
    }

    // Normal, byte, or c-string literal: "...", b"...", c"..."
    if (
      ch === '"' ||
      ((ch === 'b' || ch === 'c') && content[i + 1] === '"')
    ) {
      const startLine = line;
      advance(ch === '"' ? 1 : 2);
      while (i < len) {
        if (content[i] === '\\') {
          advance(2);
        } else if (content[i] === '"') {
          advance();
          break;
        } else {
          advance();
        }
      }
      tokens.push({ type: 'lit', text: '""', startLine, endLine: line });
      continue;
    }

    // Byte char literal: b'x', b'\''
    if (ch === 'b' && content[i + 1] === "'") {
      const startLine = line;
      advance(2);
      if (i < len && content[i] === '\\') {
        advance(2);
        while (i < len && content[i] !== "'" && content[i] !== '\n') advance();
        if (i < len && content[i] === "'") advance();
      } else if (i < len) {
        advance();
        if (i < len && content[i] === "'") advance();
      }
      tokens.push({ type: 'lit', text: "''", startLine, endLine: line });
      continue;
    }

    // Char literal vs lifetime ('a, 'static, '_)
    if (ch === "'") {
      const startLine = line;
      if (content[i + 1] === '\\') {
        // Escaped char literal: '\'', '\n', '\x7f', '\u{1234}'
        advance(2);
        while (i < len && content[i] !== "'" && content[i] !== '\n') advance();
        if (i < len && content[i] === "'") advance();
        tokens.push({ type: 'lit', text: "''", startLine, endLine: line });
        continue;
      }
      if (i + 2 < len && content[i + 1] !== "'" && content[i + 1] !== '\n' && content[i + 2] === "'") {
        // Single-character literal such as '{', '}', 'a'
        advance(3);
        tokens.push({ type: 'lit', text: "''", startLine, endLine: line });
        continue;
      }
      // Otherwise it is a Rust lifetime token (e.g. 'a, 'static, '_)
      advance();
      while (i < len && isIdentPart(content[i])) advance();
      tokens.push({ type: 'lifetime', text: "'_", startLine, endLine: line });
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      advance();
      while (i < len && isIdentPart(content[i])) advance();
      tokens.push({ type: 'ident', text: content.slice(start, i), startLine, endLine: line });
      continue;
    }

    // Single-character punctuation / symbol
    const startLine = line;
    advance();
    tokens.push({ type: 'punct', text: ch, startLine, endLine: line });
  }

  return tokens;
}

/**
 * If tokens[idx] starts an outer attribute `#[...]`, returns the index of its
 * matching `]` token and whether the attribute is exactly `#[cfg(test)]`.
 */
function parseOuterAttribute(tokens, idx) {
  if (tokens[idx]?.text !== '#' || tokens[idx + 1]?.text !== '[') {
    return null;
  }
  let depth = 0;
  let j = idx + 1;
  while (j < tokens.length) {
    if (tokens[j].text === '[') depth += 1;
    else if (tokens[j].text === ']') {
      depth -= 1;
      if (depth === 0) break;
    }
    j += 1;
  }
  if (j >= tokens.length) return null;
  const inner = tokens.slice(idx + 2, j).map((t) => t.text);
  const isCfgTest =
    inner.length === 4 &&
    inner[0] === 'cfg' &&
    inner[1] === '(' &&
    inner[2] === 'test' &&
    inner[3] === ')';
  return { endIdx: j, isCfgTest };
}

/**
 * Given the first token index of the Rust item following `#[cfg(test)]` (and any
 * stacked attributes), returns the inclusive end token index of that item.
 */
function findRustItemEnd(tokens, startIdx) {
  if (startIdx >= tokens.length) return tokens.length - 1;

  // Peek item head keywords at depth 0 to distinguish semicolon-terminated items
  // that may contain braces (`use foo::{a, b};`, `const X: S = S { a: 1 };`,
  // `static X: ... = ...;`, `type T = ...;`) from block-terminated items
  // (`mod`, `fn`, `const fn`, `struct`, `enum`, `union`, `trait`, `impl`, `extern "C" { ... }`).
  let semicolonTerminated = false;
  let k = startIdx;
  while (k < tokens.length) {
    const t = tokens[k].text;
    if (t === 'pub') {
      k += 1;
      if (tokens[k]?.text === '(') {
        let p = 1;
        k += 1;
        while (k < tokens.length && p > 0) {
          if (tokens[k].text === '(') p += 1;
          else if (tokens[k].text === ')') p -= 1;
          k += 1;
        }
      }
      continue;
    }
    if (t === 'default' || t === 'unsafe' || t === 'async') {
      k += 1;
      continue;
    }
    if (t === 'const') {
      // `const fn` / `const unsafe fn` / `const extern ... fn` is block-terminated;
      // `const NAME: Type = ...;` is semicolon-terminated.
      const next = tokens[k + 1]?.text;
      if (next === 'fn' || next === 'unsafe' || next === 'extern') {
        k += 1;
        continue;
      }
      semicolonTerminated = true;
      break;
    }
    if (t === 'use' || t === 'static' || t === 'type') {
      semicolonTerminated = true;
      break;
    }
    if (t === 'extern') {
      if (tokens[k + 1]?.text === 'crate') {
        semicolonTerminated = true;
      }
      break;
    }
    break;
  }

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i].text;
    if (t === '{') {
      braceDepth += 1;
    } else if (t === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      if (!semicolonTerminated && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        return i;
      }
    } else if (t === '(') {
      parenDepth += 1;
    } else if (t === ')') {
      if (parenDepth > 0) parenDepth -= 1;
    } else if (t === '[') {
      bracketDepth += 1;
    } else if (t === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
    } else if (t === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      return i;
    }
  }

  return tokens.length - 1;
}

/**
 * Counts production lines in a Rust source file: excludes every `#[cfg(test)]`
 * item (e.g. `#[cfg(test)] use foo::{a, b};`, `#[cfg(test)] fn helper() {}`,
 * `#[cfg(test)] mod tests { ... }`) using a lexical-aware, brace-balanced scanner
 * so production code appearing after mid-file `#[cfg(test)]` items is still counted.
 */
export function countRustProdLines(content) {
  if (!content) return 0;
  const lines = content.split(/\r?\n/);
  const tokens = tokenizeRust(content);

  const isTestLine = new Array(lines.length).fill(false);
  const hasProdTokenOnLine = new Array(lines.length).fill(false);

  let i = 0;
  while (i < tokens.length) {
    const attr = parseOuterAttribute(tokens, i);
    if (attr && attr.isCfgTest) {
      const spanStartLine = tokens[i].startLine;
      let cursor = attr.endIdx + 1;
      // Consume any stacked outer attributes attached to the same #[cfg(test)] item.
      while (cursor < tokens.length) {
        const nextAttr = parseOuterAttribute(tokens, cursor);
        if (!nextAttr) break;
        cursor = nextAttr.endIdx + 1;
      }
      const itemEndIdx = findRustItemEnd(tokens, cursor);
      const spanEndLine = tokens[Math.min(itemEndIdx, tokens.length - 1)].endLine;
      for (let ln = spanStartLine; ln <= spanEndLine; ln++) {
        isTestLine[ln] = true;
      }
      i = itemEndIdx + 1;
      continue;
    }

    for (let ln = tokens[i].startLine; ln <= tokens[i].endLine; ln++) {
      hasProdTokenOnLine[ln] = true;
    }
    i += 1;
  }

  const keptLines = [];
  for (let ln = 0; ln < lines.length; ln++) {
    if (isTestLine[ln] && !hasProdTokenOnLine[ln]) {
      continue;
    }
    keptLines.push(lines[ln]);
  }

  let end = keptLines.length;
  while (end > 0 && keptLines[end - 1].trim() === '') {
    end -= 1;
  }
  return end;
}

function walkFiles(dir, exts, results) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walkFiles(path.join(dir, entry.name), exts, results);
    } else if (entry.isFile()) {
      if (!exts.some((ext) => entry.name.endsWith(ext))) continue;
      results.push(path.join(dir, entry.name));
    }
  }
}

export function collectScopeFiles(rootDir, scope) {
  const results = [];
  if (scope.id === 'server-rust') {
    for (const parent of ['server/crates', 'server/bins']) {
      const parentDir = path.join(rootDir, parent);
      if (!fs.existsSync(parentDir)) continue;
      for (const pkg of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        walkFiles(path.join(parentDir, pkg.name, 'src'), ['.rs'], results);
      }
    }
  } else if (Array.isArray(scope.roots)) {
    for (const rootRel of scope.roots) {
      walkFiles(path.join(rootDir, rootRel), scope.exts, results);
    }
  } else {
    walkFiles(path.join(rootDir, scope.root), scope.exts, results);
  }
  return results.sort();
}

export function loadBaselinesFile(baselinesPath = BASELINES_FILE) {
  if (!fs.existsSync(baselinesPath)) {
    return { ...LEGACY_BASELINES };
  }
  const raw = JSON.parse(fs.readFileSync(baselinesPath, 'utf8'));
  const entries = raw && typeof raw.baselines === 'object' && raw.baselines !== null ? raw.baselines : raw;
  return { ...entries };
}

/**
 * Computes the shrink-only baseline map for all currently oversized files across
 * the active monorepo scopes.
 */
export function computeCurrentBaselines({ rootDir = process.cwd(), scopes = MONOREPO_SCOPES } = {}) {
  const baselines = {};
  for (const scope of scopes) {
    const files = collectScopeFiles(rootDir, scope);
    for (const fullPath of files) {
      const relPath = toPosix(path.relative(rootDir, fullPath));
      if (VENDORED_UPSTREAM_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;
      if (TEST_FILE_RE.test(relPath)) continue;
      const content = fs.readFileSync(fullPath, 'utf8');
      const count = scope.kind === 'rust' ? countRustProdLines(content) : countLines(content);
      if (count > scope.maxLines) {
        baselines[relPath] = count;
      }
    }
  }
  return Object.fromEntries(Object.entries(baselines).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Checks all active monorepo production files against per-scope line caps and
 * shrink-only baselines.
 */
export function lintFileSizeRatchet({
  rootDir = process.cwd(),
  maxProdLines = DEFAULT_MAX_PROD_LINES,
  baselines = null,
  scopes = MONOREPO_SCOPES,
} = {}) {
  const effectiveBaselines = baselines ?? loadBaselinesFile();
  const useCustomRustCap = maxProdLines !== DEFAULT_MAX_PROD_LINES;
  const findings = [];

  for (const scope of scopes) {
    const scopeCap = scope.kind === 'rust' && useCustomRustCap ? maxProdLines : scope.maxLines;
    const files = collectScopeFiles(rootDir, scope);

    for (const fullPath of files) {
      const relPath = toPosix(path.relative(rootDir, fullPath));
      if (VENDORED_UPSTREAM_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
        continue;
      }
      if (TEST_FILE_RE.test(relPath)) {
        continue;
      }

      const content = fs.readFileSync(fullPath, 'utf8');
      const prodLines = scope.kind === 'rust' ? countRustProdLines(content) : countLines(content);

      const legacyCap = Object.prototype.hasOwnProperty.call(effectiveBaselines, relPath)
        ? effectiveBaselines[relPath]
        : null;
      const effectiveCap =
        legacyCap !== null && legacyCap > scopeCap ? legacyCap : scopeCap;

      if (prodLines > effectiveCap) {
        const isLegacy = legacyCap !== null && legacyCap > scopeCap;
        const unit = scope.kind === 'rust' ? 'prod lines' : 'lines';
        findings.push({
          rule: 'file-size-ratchet',
          scope: scope.id,
          file: relPath,
          line: effectiveCap + 1,
          prodLines,
          limit: effectiveCap,
          message: isLegacy
            ? `Legacy file "${relPath}" grew to ${prodLines} ${unit} (shrink-only baseline: <= ${effectiveCap}, ${scope.label} target: <= ${scopeCap}). Fix: split new logic into a focused sub-module and shrink this file instead of raising the baseline.`
            : `${scope.label} file "${relPath}" has ${prodLines} ${unit} (limit: <= ${scopeCap}). Fix: split this file into cohesive sub-modules so production code stays <= ${scopeCap} ${unit}.`,
        });
      }
    }
  }

  return findings;
}

function parseCliArgs(argv) {
  let maxProdLines = DEFAULT_MAX_PROD_LINES;
  let strictRefactored = false;
  let writeBaselines = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict-refactored') {
      strictRefactored = true;
    } else if (arg === '--write-baselines') {
      writeBaselines = true;
    } else if (arg === '--max-lines' && argv[i + 1]) {
      maxProdLines = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--max-lines=')) {
      maxProdLines = Number(arg.slice('--max-lines='.length));
    }
  }
  return { maxProdLines, strictRefactored, writeBaselines };
}

function main() {
  const { maxProdLines, strictRefactored, writeBaselines } = parseCliArgs(process.argv.slice(2));
  const started = performance.now();

  if (writeBaselines) {
    const baselines = computeCurrentBaselines({ rootDir: process.cwd() });
    const payload = {
      version: 1,
      note: 'Shrink-only file-size baselines for pre-existing oversized files across active monorepo scopes. Never raise a baseline; split files and lower or remove entries.',
      baselines,
    };
    fs.writeFileSync(BASELINES_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `file-size-ratchet: wrote ${Object.keys(baselines).length} baseline(s) to ${toPosix(path.relative(process.cwd(), BASELINES_FILE))}`,
    );
    return;
  }

  const findings = lintFileSizeRatchet({
    rootDir: process.cwd(),
    maxProdLines,
    baselines: strictRefactored ? {} : null,
  });
  const elapsedMs = Math.round(performance.now() - started);

  if (findings.length === 0) {
    console.log(`file-size-ratchet: ok (${MONOREPO_SCOPES.length} scopes, ${elapsedMs}ms)`);
    return;
  }

  for (const f of findings) {
    console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
  }
  console.error(
    `\nfile-size-ratchet failed with ${findings.length} violation(s) (${elapsedMs}ms).`,
  );
  process.exit(1);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) {
  main();
}
