#!/usr/bin/env node
/**
 * Deterministic repository lint for fdbase ("Lint before prose").
 * Zero external dependencies — pure Node 22 ESM, runs in <500ms.
 *
 * Usage:
 *   node tools/repo-lint.mjs                       # Full-repo scan
 *   node tools/repo-lint.mjs --staged              # Scan only git staged files / added lines
 *   node tools/repo-lint.mjs --diff-base <git-ref> # Also enforce effective diff size <= 1500 lines
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lintFileSizeRatchet } from './file-size-ratchet.mjs';
import { checkApiClientSync } from './generate-api-client.mjs';
import { runIosDesignLint } from './ios-design-lint.mjs';
import { lintMigrationsDir } from './migrate-lint.mjs';
import { lintSqlOwnership } from './sql-ownership-lint.mjs';
import { checkNoHardcodedFontSize, checkNshFontWeightGuardrails } from './typography-lint.mjs';

const BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/;
const HEX_COLOR_RE =
  /(?<![A-Za-z0-9_/-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F_-])/g;
const TRANSITION_ALL_RE = /\btransition(?:-property)?\s*:\s*all\b/i;
const NATIVE_DIALOG_RE = /\bwindow\.(alert|confirm|prompt)\s*\(/;
const ALLOW_ATTR_RE = /#!?\[allow\(([^)]+)\)\]/;
const REASON_COMMENT_RE = /\/\/.*(?:\breason\s*:|--)/i;
const DISABLE_DIRECTIVE_RE =
  /(?:eslint-disable(?:-next-line|-line)?|stylelint-disable(?:-next-line|-line)?|@ts-expect-error|@ts-ignore)\b(.*)$/;
const EMPTY_CATCH_OPEN_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
const WAIT_FOR_TIMEOUT_RE = /\.waitForTimeout\s*\(/;
const PROMISE_SETTIMEOUT_RE = /\bnew\s+Promise\s*\(.*\bsetTimeout\s*\(/;
const LOCATOR_SCREENSHOT_RE =
  /\.(?:locator|getBy(?:Role|Text|Label|Placeholder|AltText|Title|TestId))\s*\([^)]*\)(?:\.[A-Za-z0-9_]+\([^)]*\))*\.screenshot\s*\(/;
const CLIP_SCREENSHOT_RE = /\.screenshot\s*\(\s*\{[^}]*\bclip\s*:/;
const TODO_MARKER_RE = /\b(TODO|FIXME)\b/;
const SERVER_ROUTE_RE = /^server\/crates\/fdbase-server\/src\/routes\/.*\.rs$/;
const MAX_WHATS_NEW_BYTES = 300 * 1024;

// Shrink-only legacy caps for pre-existing violations outside C18 owned_paths.
// Any new violation in any file (or exceeding the cap in a legacy file) fails immediately.
const LEGACY_DISABLE_REASON_CAPS = Object.freeze({
  'apps/web/src/state/app-store.tsx': 1,
});
const LEGACY_FIXED_SLEEP_CAPS = Object.freeze({
  'apps/web/e2e/stage4-ui-interactions.spec.ts': 2,
  'apps/web/e2e/helpers.ts': 1,
});

/**
 * Vendored third-party upstream Rust sources (ADR-0007 §2) are isolated from
 * FDBase-authored style lints (`allow-needs-reason`, `no-todo-marker`), while
 * ALWAYS remaining subject to security/architecture redlines (`no-sqlite-dep`,
 * `no-bidi-unicode`, `no-secret-files`). FDBase's `src/bridge/` & `src/lib.rs`
 * are NEVER exempted.
 */
export const VENDORED_UPSTREAM_PREFIXES = Object.freeze([
  'server/crates/fdbase-agent-zeroclaw/src/upstream/',
]);

const FORBIDDEN_SQLITE_CRATES = new Set(['rusqlite', 'libsqlite3-sys', 'sqlx-sqlite']);
const SQLX_SQLITE_FEATURE_RE = /^sqlite(?:[-_].*)?$/i;
const LOCK_INERT_SQLX_SQLITE_PARENTS = new Set(['sqlx', 'sqlx-macros-core']);

function isVendoredUpstreamPath(relPath) {
  const p = toPosix(relPath);
  return VENDORED_UPSTREAM_PREFIXES.some((prefix) => p.startsWith(prefix));
}

const DEFAULT_WARN_DIFF_LINES = 1000;
const DEFAULT_MAX_DIFF_LINES = 1500;

const SCREENSHOT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_SCREENSHOT_PREFIXES = [
  'brand/',
  'apps/web/public/',
  'apps/web/e2e/__snapshots__/',
  'apps/NSH/assets/',
  'apps/NSH/build/',
  'apps/ios/App/Resources/',
  'apps/ios/Tests/',
  'site/public/',
  'docs/design/assets/',
  'docs/design/reference/',
  'assets/',
];
const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const USES_LINE_RE = /^\s*(?:-\s*)?uses\s*:\s*(.+)$/;
const PINNED_SHA_RE = /@[0-9a-f]{40}$/;

const NSH_POPOVER_SOURCE_RE = /^apps\/NSH\/src\/.*\.tsx$/;
const NSH_UI_SOURCE_RE = /^apps\/NSH\/src\/(?:views|shell|ui)\/.*\.tsx$/;
const NSH_EMOJI_OR_GLYPH_TEST_RE =
  /[\p{Extended_Pictographic}\u{1F517}\u{2606}\u{2605}\u{263A}\u{1F5BC}\u{2610}\u{275D}\u{2715}\u{22EE}]/u;
const NSH_EMOJI_OR_GLYPH_RE =
  /[\p{Extended_Pictographic}\u{1F517}\u{2606}\u{2605}\u{263A}\u{1F5BC}\u{2610}\u{275D}\u{2715}\u{22EE}]\uFE0F?/gu;

const DOC_BUDGET_LIMITS = new Map([
  ['AGENTS.md', 80],
  ['server/crates/AGENTS.md', 70],
  ['apps/web/AGENTS.md', 65],
  ['REVIEW.md', 60],
  ['ROADMAP.md', 500],
  ['docs/STATUS.md', 80],
]);

const NO_ARCHIVE_BACKLINK_FILES = new Set([
  'AGENTS.md',
  'ROADMAP.md',
  'docs/DECISIONS.md',
  'docs/STATUS.md',
  'REVIEW.md',
]);

const MD_FENCE_RE = /^\s*(`{3,}|~{3,})/;
const MD_INLINE_CODE_RE = /`[^`\n]*`/g;
const MD_LINK_RE = /!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+["'][^"']*["'])?\s*\)/g;
const MD_EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|fdb:|tel:|data:|javascript:)/i;

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.wasm',
  '.mp4',
  '.mp3',
  '.mov',
  '.bin',
  '.exe',
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const ALLOWED_PUBLIC_KEY_FILES = new Set([
  'plugins/registry/public.key',
]);

const GENERATED_OR_LOCK_FILES = new Set([
  'Cargo.lock',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'docs/openapi.json',
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isBinaryPath(relPath) {
  return BINARY_EXTS.has(path.extname(relPath).toLowerCase());
}

function isTestSourcePath(relPath) {
  const p = toPosix(relPath);
  return (
    p.includes('/tests/') ||
    p.startsWith('tests/') ||
    /_test\.rs$/.test(p) ||
    /\.test\.[cm]?[jt]sx?$/.test(p) ||
    /-test\.(?:[cm]?[jt]sx?|py)$/.test(p) ||
    /\.spec\.[cm]?[jt]sx?$/.test(p)
  );
}

function isProdSourcePath(relPath) {
  const p = toPosix(relPath);
  if (isTestSourcePath(p) || isVendoredUpstreamPath(p)) return false;
  if (
    (p.startsWith('server/crates/') ||
      p.startsWith('server/bins/') ||
      p.startsWith('plugins/crates/') ||
      p.startsWith('plugins/plugins/')) &&
    p.endsWith('.rs')
  ) {
    return true;
  }
  if (p.startsWith('apps/web/src/') && /\.(ts|tsx|css)$/.test(p)) {
    return true;
  }
  return false;
}

function isExcludedFromDiffSize(relPath) {
  const p = toPosix(relPath);
  if (isBinaryPath(p) || isTestSourcePath(p)) return true;
  if (p.endsWith('.md') || p.startsWith('docs/')) return true;
  if (GENERATED_OR_LOCK_FILES.has(p) || GENERATED_OR_LOCK_FILES.has(path.basename(p))) {
    return true;
  }
  if (
    p.startsWith('apps/web/dist/') ||
    p.startsWith('apps/NSH/.nsh/') ||
    p.startsWith('apps/NSH/build/') ||
    p.startsWith('site/dist/') ||
    p.endsWith('.min.js') ||
    p.endsWith('.map')
  ) {
    return true;
  }
  return false;
}

function countLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function hasYamlFrontmatterDescription(content) {
  const normalized = content.replace(/^\uFEFF/, '');
  if (!/^---\r?\n/.test(normalized)) return false;
  const rest = normalized.replace(/^---\r?\n/, '');
  const endMatch = /\r?\n---(?:\r?\n|$)/.exec(rest);
  if (!endMatch) return false;
  const frontmatter = rest.slice(0, endMatch.index);
  return /^description\s*:\s*\S+/m.test(frontmatter);
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function listFilesViaGit(rootDir, staged) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  const out = execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const seen = new Set();
  const files = [];
  for (const raw of out.split('\0')) {
    if (!raw) continue;
    const p = toPosix(raw);
    if (seen.has(p)) continue;
    seen.add(p);
    if (p.startsWith('.gemini-task/') || p.startsWith('.gemini-swarm/')) continue;
    if (!fs.existsSync(path.join(rootDir, p))) continue;
    files.push(p);
  }
  return files;
}

function listFilesViaFs(rootDir) {
  const results = [];
  const skipDirs = new Set([
    '.git',
    'node_modules',
    'target',
    'dist',
    '.build',
    '.gradle',
    '.nsh',
    '.gemini-task',
    '.gemini-swarm',
  ]);
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(toPosix(path.relative(rootDir, full)));
      }
    }
  }
  walk(rootDir);
  return results;
}

function getStagedAddedLines(rootDir, relPaths) {
  /** @type {Map<string, Array<{ line: number, text: string }>>} */
  const map = new Map();
  if (relPaths.length === 0) return map;
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--unified=0', '--no-color', '--', ...relPaths],
    {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let currentFile = null;
  let nextLine = 0;
  for (const raw of out.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      currentFile = toPosix(raw.slice(6));
      if (!map.has(currentFile)) map.set(currentFile, []);
      continue;
    }
    if (raw.startsWith('@@ ')) {
      const m = /\+(\d+)/.exec(raw);
      nextLine = m ? Number(m[1]) : 0;
      continue;
    }
    if (currentFile && raw.startsWith('+') && !raw.startsWith('+++')) {
      map.get(currentFile).push({ line: nextLine, text: raw.slice(1) });
      nextLine += 1;
    }
  }
  return map;
}

/**
 * Computes a boolean array indicating whether each 0-indexed line in a Rust file
 * lies inside a `#[cfg(test)]` block.
 */
function computeRustCfgTestLines(lines) {
  const inTest = new Array(lines.length).fill(false);
  let pendingCfgTest = false;
  let active = false;
  let braceDepth = 0;
  let sawOpenBrace = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!active && /^#\[cfg\(test\)\]/.test(trimmed)) {
      pendingCfgTest = true;
      inTest[i] = true;
      continue;
    }
    if (pendingCfgTest) {
      inTest[i] = true;
      if (trimmed.startsWith('#[') || trimmed === '' || trimmed.startsWith('//')) {
        continue;
      }
      active = true;
      pendingCfgTest = false;
      braceDepth = 0;
      sawOpenBrace = false;
    }
    if (active) {
      inTest[i] = true;
      for (const ch of lines[i]) {
        if (ch === '{') {
          braceDepth += 1;
          sawOpenBrace = true;
        } else if (ch === '}') {
          braceDepth -= 1;
        }
      }
      if ((sawOpenBrace && braceDepth <= 0) || (!sawOpenBrace && trimmed.endsWith(';'))) {
        active = false;
      }
    }
  }
  return inTest;
}

export function checkSecretFile(relPath) {
  const p = toPosix(relPath);
  if (ALLOWED_PUBLIC_KEY_FILES.has(p)) return null;
  const base = path.basename(p).toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) return null;

  const isSecret =
    /^\.env($|\.)/.test(base) ||
    base === '.master.key' ||
    base === 'release.secret' ||
    base.endsWith('.pem') ||
    base.endsWith('.key');

  if (!isSecret) return null;
  return {
    rule: 'no-secret-files',
    file: p,
    line: 1,
    message: `Tracked or staged secret file "${p}" is forbidden. Fix: untrack with "git rm --cached ${p}", add it to .gitignore, and rotate any exposed secret (see AGENTS.md and REVIEW.md).`,
  };
}

export function checkNoRawHex(relPath, content) {
  const p = toPosix(relPath);
  if (
    !p.startsWith('apps/web/src/') ||
    !/\.(ts|tsx|css)$/.test(p) ||
    p === 'apps/web/src/styles/theme.css'
  ) {
    return [];
  }
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    // Strip inline `url(#...)` SVG fragment references before checking hex colors.
    const sanitized = line.replace(/url\(\s*['"]?#[A-Za-z0-9_-]+['"]?\s*\)/g, '');
    HEX_COLOR_RE.lastIndex = 0;
    let m;
    while ((m = HEX_COLOR_RE.exec(sanitized)) !== null) {
      findings.push({
        rule: 'no-raw-hex',
        file: p,
        line: i + 1,
        message: `Raw hex color "${m[0]}" is forbidden outside apps/web/src/styles/theme.css. Fix: replace with a CSS custom property from apps/web/src/styles/theme.css (see apps/web/AGENTS.md and docs/design/visual-language.md).`,
      });
    }
  }
  return findings;
}

export function checkNoTransitionAll(relPath, content) {
  const p = toPosix(relPath);
  if (!p.startsWith('apps/web/src/') || !p.endsWith('.css')) return [];
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    if (TRANSITION_ALL_RE.test(lines[i])) {
      findings.push({
        rule: 'no-transition-all',
        file: p,
        line: i + 1,
        message: `"transition: all" is forbidden in CSS. Fix: list explicit animatable properties (e.g., "transition: background-color var(--hover), color var(--hover)") (see apps/web/AGENTS.md and docs/design/desktop-styles.md).`,
      });
    }
  }
  return findings;
}

export function checkNoNativeDialogs(relPath, content) {
  const p = toPosix(relPath);
  if (!p.startsWith('apps/web/src/') || !/\.(ts|tsx)$/.test(p)) return [];
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    const m = NATIVE_DIALOG_RE.exec(lines[i]);
    if (m) {
      findings.push({
        rule: 'no-native-dialogs',
        file: p,
        line: i + 1,
        message: `Native browser dialog "window.${m[1]}(" is forbidden. Fix: use an accessible @base-ui/react Dialog from apps/web/src/primitives/BasePrimitives.tsx (see apps/web/AGENTS.md).`,
      });
    }
  }
  return findings;
}

export function checkNoCrossModDep(relPath, content) {
  const p = toPosix(relPath);
  const match = /^server\/crates\/(fdbase-mod-[^/]+)\/Cargo\.toml$/.exec(p);
  if (!match) return [];
  const selfMod = match[1];
  const findings = [];
  const lines = content.split('\n');
  let inDepsSection = false;

  for (let i = 0; i < lines.length; i++) {
    const code = lines[i].split('#')[0].trim();
    if (!code) continue;
    const section = /^\[([^\]]+)\]$/.exec(code);
    if (section) {
      const name = section[1].trim();
      inDepsSection =
        name === 'dependencies' ||
        name === 'dev-dependencies' ||
        name === 'build-dependencies' ||
        name.endsWith('.dependencies') ||
        name.endsWith('.dev-dependencies') ||
        name.endsWith('.build-dependencies');
      continue;
    }
    if (!inDepsSection) continue;
    const depMatch = /\b(fdbase-mod-[a-z0-9_-]+)\b/.exec(code);
    if (depMatch && depMatch[1] !== selfMod) {
      findings.push({
        rule: 'no-cross-mod-dep',
        file: p,
        line: i + 1,
        message: `L3 module "${selfMod}" must not depend on "${depMatch[1]}". Fix: remove the cross-module dependency and share traits or DTOs via server/crates/fdbase-proto or server/crates/fdbase-core (see server/crates/AGENTS.md).`,
      });
    }
  }
  return findings;
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function countUnquotedDelims(text, openChar, closeChar) {
  let delta = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === openChar) delta += 1;
    else if (ch === closeChar) delta -= 1;
  }
  return delta;
}

function isDepsSectionName(name) {
  return (
    name === 'dependencies' ||
    name === 'dev-dependencies' ||
    name === 'build-dependencies' ||
    name === 'workspace.dependencies' ||
    name.endsWith('.dependencies') ||
    name.endsWith('.dev-dependencies') ||
    name.endsWith('.build-dependencies')
  );
}

function extractDepsSubtableDep(name) {
  const m =
    /^(?:(?:workspace|target\.[^.]+)\.)?(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/.exec(
      name,
    );
  return m ? m[1] : null;
}

function sqliteViolation(file, line, detail) {
  return {
    rule: 'no-sqlite-dep',
    file,
    line,
    message: `${detail} FDBase enforces PostgreSQL 17 single-engine SSOT with zero SQLite / libsqlite3 (see AGENTS.md and docs/adr/0007-builtin-zeroclaw-default-agent.md). Fix: remove rusqlite/libsqlite3-sys/sqlx-sqlite and any sqlx "sqlite" feature, persist state via PG17 or in-memory adapters, and verify with "cargo tree | grep -i sqlite".`,
  };
}

function checkNoSqliteDepCargoToml(p, content) {
  const findings = [];
  const lines = content.split(/\r?\n/);

  let sectionKind = 'other'; // 'deps' | 'deps-subtable' | 'features' | 'other'
  let subtableDep = null;
  let subtableIsSqlx = false;
  let inSubtableFeaturesArray = false;
  let subtableBracketDepth = 0;

  // Multi-line inline dependency tracking for `sqlx = { ... }` or `alias = { package = "sqlx", ... }`
  let inlineDepActive = false;
  let inlineDepIsSqlx = false;
  let inlineBraceDepth = 0;
  let inlineFeaturesArray = false;
  let inlineBracketDepth = 0;

  const inspectFeaturesTokens = (text, lineNum) => {
    for (const m of text.matchAll(/["']([^"']+)["']/g)) {
      if (SQLX_SQLITE_FEATURE_RE.test(m[1])) {
        findings.push(
          sqliteViolation(
            p,
            lineNum,
            `Forbidden sqlx SQLite feature "${m[1]}" enabled in "${p}".`,
          ),
        );
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const code = stripTomlComment(lines[i]).trim();
    if (!code) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(code);
    if (sectionMatch) {
      const name = sectionMatch[1].trim();
      inlineDepActive = false;
      inlineDepIsSqlx = false;
      inlineBraceDepth = 0;
      inlineFeaturesArray = false;
      inlineBracketDepth = 0;
      inSubtableFeaturesArray = false;
      subtableBracketDepth = 0;
      subtableDep = null;
      subtableIsSqlx = false;

      if (isDepsSectionName(name)) {
        sectionKind = 'deps';
      } else if (name === 'features') {
        sectionKind = 'features';
      } else {
        const dep = extractDepsSubtableDep(name);
        if (dep) {
          sectionKind = 'deps-subtable';
          subtableDep = dep;
          subtableIsSqlx = dep === 'sqlx';
          if (FORBIDDEN_SQLITE_CRATES.has(dep)) {
            findings.push(
              sqliteViolation(p, i + 1, `Forbidden SQLite dependency "[${name}]" in "${p}".`),
            );
          }
        } else {
          sectionKind = 'other';
        }
      }
      continue;
    }

    if (sectionKind === 'features') {
      const featRefs = code.matchAll(/["']([^"']+)["']/g);
      for (const m of featRefs) {
        const token = m[1].trim();
        if (
          /^sqlx\??\/sqlite(?:[-_].*)?$/i.test(token) ||
          /^(?:dep:)?(?:rusqlite|libsqlite3-sys|sqlx-sqlite)(?:\/.*)?$/i.test(token)
        ) {
          findings.push(
            sqliteViolation(
              p,
              i + 1,
              `Forbidden SQLite feature reference "${token}" in [features] of "${p}".`,
            ),
          );
        }
      }
      continue;
    }

    if (sectionKind === 'deps-subtable') {
      const pkgMatch = /^package\s*=\s*["']([^"']+)["']/.exec(code);
      if (pkgMatch) {
        if (FORBIDDEN_SQLITE_CRATES.has(pkgMatch[1])) {
          findings.push(
            sqliteViolation(
              p,
              i + 1,
              `Forbidden SQLite dependency package "${pkgMatch[1]}" (aliased as "${subtableDep}") in "${p}".`,
            ),
          );
        } else if (pkgMatch[1] === 'sqlx') {
          subtableIsSqlx = true;
        }
      }
      if (subtableIsSqlx) {
        const featStart = /^features\s*=\s*(.*)$/.exec(code);
        if (featStart) {
          const rhs = featStart[1];
          inspectFeaturesTokens(rhs, i + 1);
          subtableBracketDepth = countUnquotedDelims(rhs, '[', ']');
          inSubtableFeaturesArray = subtableBracketDepth > 0;
        } else if (inSubtableFeaturesArray) {
          inspectFeaturesTokens(code, i + 1);
          subtableBracketDepth += countUnquotedDelims(code, '[', ']');
          if (subtableBracketDepth <= 0) {
            inSubtableFeaturesArray = false;
            subtableBracketDepth = 0;
          }
        }
      }
      continue;
    }

    if (sectionKind === 'deps') {
      if (!inlineDepActive) {
        const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(code);
        if (!kv) continue;
        const depKey = kv[1];
        const rhs = kv[2];

        if (FORBIDDEN_SQLITE_CRATES.has(depKey)) {
          findings.push(
            sqliteViolation(p, i + 1, `Forbidden SQLite dependency "${depKey}" in "${p}".`),
          );
        }

        const pkgAlias = /\bpackage\s*=\s*["']([^"']+)["']/.exec(rhs);
        if (pkgAlias && FORBIDDEN_SQLITE_CRATES.has(pkgAlias[1])) {
          findings.push(
            sqliteViolation(
              p,
              i + 1,
              `Forbidden SQLite dependency package "${pkgAlias[1]}" (aliased as "${depKey}") in "${p}".`,
            ),
          );
        }

        const isSqlx = depKey === 'sqlx' || pkgAlias?.[1] === 'sqlx';
        const braceDelta = countUnquotedDelims(rhs, '{', '}');
        if (braceDelta > 0) {
          inlineDepActive = true;
          inlineDepIsSqlx = isSqlx;
          inlineBraceDepth = braceDelta;
          inlineFeaturesArray = false;
          inlineBracketDepth = 0;
        }

        if (isSqlx) {
          const featMatch = /\bfeatures\s*=\s*(\[.*)/.exec(rhs);
          if (featMatch) {
            inspectFeaturesTokens(featMatch[1], i + 1);
            const bDelta = countUnquotedDelims(featMatch[1], '[', ']');
            if (bDelta > 0) {
              inlineFeaturesArray = true;
              inlineBracketDepth = bDelta;
            }
          }
        }
      } else {
        const pkgAlias = /\bpackage\s*=\s*["']([^"']+)["']/.exec(code);
        if (pkgAlias) {
          if (FORBIDDEN_SQLITE_CRATES.has(pkgAlias[1])) {
            findings.push(
              sqliteViolation(
                p,
                i + 1,
                `Forbidden SQLite dependency package "${pkgAlias[1]}" in "${p}".`,
              ),
            );
          } else if (pkgAlias[1] === 'sqlx') {
            inlineDepIsSqlx = true;
          }
        }

        if (inlineDepIsSqlx) {
          if (!inlineFeaturesArray) {
            const featMatch = /\bfeatures\s*=\s*(\[.*)/.exec(code);
            if (featMatch) {
              inspectFeaturesTokens(featMatch[1], i + 1);
              const bDelta = countUnquotedDelims(featMatch[1], '[', ']');
              if (bDelta > 0) {
                inlineFeaturesArray = true;
                inlineBracketDepth = bDelta;
              }
            }
          } else {
            inspectFeaturesTokens(code, i + 1);
            inlineBracketDepth += countUnquotedDelims(code, '[', ']');
            if (inlineBracketDepth <= 0) {
              inlineFeaturesArray = false;
              inlineBracketDepth = 0;
            }
          }
        }

        inlineBraceDepth += countUnquotedDelims(code, '{', '}');
        if (inlineBraceDepth <= 0) {
          inlineDepActive = false;
          inlineDepIsSqlx = false;
          inlineBraceDepth = 0;
          inlineFeaturesArray = false;
          inlineBracketDepth = 0;
        }
      }
    }
  }

  return findings;
}

function parseCargoLockPackages(content) {
  const lines = content.split(/\r?\n/);
  const packages = [];
  let current = null;
  let inDepsArray = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '[[package]]') {
      if (current) packages.push(current);
      current = { name: '', line: i + 1, deps: [] };
      inDepsArray = false;
      continue;
    }
    if (!current) continue;
    if (trimmed.startsWith('[')) {
      inDepsArray = false;
      continue;
    }
    const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(trimmed);
    if (nameMatch && !current.name) {
      current.name = nameMatch[1];
      current.line = i + 1;
      continue;
    }
    if (/^dependencies\s*=\s*\[/.test(trimmed)) {
      inDepsArray = true;
      for (const m of trimmed.matchAll(/"([^"]+)"/g)) {
        current.deps.push(m[1].split(/\s+/)[0]);
      }
      if (trimmed.includes(']')) inDepsArray = false;
      continue;
    }
    if (inDepsArray) {
      for (const m of trimmed.matchAll(/"([^"]+)"/g)) {
        current.deps.push(m[1].split(/\s+/)[0]);
      }
      if (trimmed.includes(']')) inDepsArray = false;
    }
  }
  if (current) packages.push(current);
  return packages;
}

function checkNoSqliteDepCargoLock(p, content) {
  const packages = parseCargoLockPackages(content);
  /** @type {Map<string, Set<string>>} */
  const parentsByDep = new Map();

  for (const pkg of packages) {
    for (const dep of pkg.deps) {
      if (!parentsByDep.has(dep)) parentsByDep.set(dep, new Set());
      parentsByDep.get(dep).add(pkg.name);
    }
  }

  const sqlxSqliteParents = [...(parentsByDep.get('sqlx-sqlite') ?? [])];
  const isInertSqlxSqlite =
    sqlxSqliteParents.length > 0 &&
    sqlxSqliteParents.every((parent) => LOCK_INERT_SQLX_SQLITE_PARENTS.has(parent));

  const findings = [];
  for (const pkg of packages) {
    if (pkg.name === 'rusqlite') {
      findings.push(
        sqliteViolation(p, pkg.line, `Forbidden SQLite crate "rusqlite" locked in "${p}".`),
      );
      continue;
    }
    if (pkg.name === 'sqlx-sqlite') {
      if (!isInertSqlxSqlite) {
        const who = sqlxSqliteParents.length > 0 ? ` (referenced by: ${sqlxSqliteParents.join(', ')})` : '';
        findings.push(
          sqliteViolation(p, pkg.line, `Forbidden SQLite crate "sqlx-sqlite" locked in "${p}"${who}.`),
        );
      }
      continue;
    }
    if (pkg.name === 'libsqlite3-sys') {
      const parents = [...(parentsByDep.get('libsqlite3-sys') ?? [])];
      const onlyInertSqlx =
        isInertSqlxSqlite && parents.length > 0 && parents.every((parent) => parent === 'sqlx-sqlite');
      if (!onlyInertSqlx) {
        const who = parents.length > 0 ? ` (referenced by: ${parents.join(', ')})` : '';
        findings.push(
          sqliteViolation(
            p,
            pkg.line,
            `Forbidden SQLite C-binding crate "libsqlite3-sys" locked in "${p}"${who}.`,
          ),
        );
      }
    }
  }
  return findings;
}

export function checkNoSqliteDep(relPath, content) {
  const p = toPosix(relPath);
  if (
    p.startsWith('docs/archive/') ||
    p.includes('/docs/archive/') ||
    p.startsWith('target/') ||
    p.includes('/target/')
  ) {
    return [];
  }
  const base = path.basename(p);
  if (base === 'Cargo.toml') {
    return checkNoSqliteDepCargoToml(p, content);
  }
  if (base === 'Cargo.lock') {
    return checkNoSqliteDepCargoLock(p, content);
  }
  return [];
}

export function checkAllowNeedsReason(relPath, content) {
  const p = toPosix(relPath);
  if (
    !(p.startsWith('server/crates/') || p.startsWith('server/bins/')) ||
    !p.endsWith('.rs') ||
    isTestSourcePath(p) ||
    isVendoredUpstreamPath(p)
  ) {
    return [];
  }
  const findings = [];
  const lines = content.split('\n');
  const inTest = computeRustCfgTestLines(lines);

  for (let i = 0; i < lines.length; i++) {
    if (inTest[i]) continue;
    const line = lines[i];
    const m = ALLOW_ATTR_RE.exec(line);
    if (!m) continue;

    const inner = m[1].trim();
    // Benign arity lint exempted from mandatory reason comments.
    if (inner === 'clippy::too_many_arguments') continue;

    // Exempt `#[allow(dead_code)]` directly paired with `#[derive(...ToSchema...)]`.
    if (inner === 'dead_code') {
      let hasToSchema = false;
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        const prev = lines[j].trim();
        if (prev.includes('ToSchema')) {
          hasToSchema = true;
          break;
        }
        if (!prev.startsWith('#[') && prev !== '') break;
      }
      if (hasToSchema) continue;
    }

    if (REASON_COMMENT_RE.test(line)) continue;

    // Check preceding line (allowing stacked `#[...]` attributes in between).
    let hasPrecedingReason = false;
    for (let j = i - 1; j >= 0; j--) {
      const prev = lines[j].trim();
      if (REASON_COMMENT_RE.test(prev)) {
        hasPrecedingReason = true;
        break;
      }
      if (prev.startsWith('#[')) continue;
      break;
    }

    if (!hasPrecedingReason) {
      findings.push({
        rule: 'allow-needs-reason',
        file: p,
        line: i + 1,
        message: `Undocumented "${m[0]}" attribute. Fix: add a "// reason: <why>" or "// -- <why>" comment on the same or preceding line, or fix the underlying warning (see server/crates/AGENTS.md).`,
      });
    }
  }
  return findings;
}

export function checkNoBidiUnicode(relPath, content) {
  const p = toPosix(relPath);
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = BIDI_RE.exec(lines[i]);
    if (m) {
      const hex = m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      findings.push({
        rule: 'no-bidi-unicode',
        file: p,
        line: i + 1,
        message: `Hidden Unicode bidirectional control character (U+${hex}) detected. Fix: remove invisible bidi override/isolate characters to prevent Trojan Source spoofing (see AGENTS.md and REVIEW.md).`,
      });
    }
  }
  return findings;
}

export function checkNoTodoMarker(relPath, content, addedLines = null) {
  const p = toPosix(relPath);
  if (!isProdSourcePath(p)) return [];
  const findings = [];

  if (addedLines !== null) {
    for (const entry of addedLines) {
      const m = TODO_MARKER_RE.exec(entry.text);
      if (m) {
        findings.push({
          rule: 'no-todo-marker',
          file: p,
          line: entry.line,
          message: `Bare "${m[1]}" marker in staged production code. Fix: finish the work now or remove the dead code/placeholder instead of leaving a deferred marker (see AGENTS.md "No legacy").`,
        });
      }
    }
    return findings;
  }

  const lines = content.split('\n');
  const inTest = p.endsWith('.rs') ? computeRustCfgTestLines(lines) : null;
  for (let i = 0; i < lines.length; i++) {
    if (inTest && inTest[i]) continue;
    const m = TODO_MARKER_RE.exec(lines[i]);
    if (m) {
      findings.push({
        rule: 'no-todo-marker',
        file: p,
        line: i + 1,
        message: `Bare "${m[1]}" marker in production source. Fix: finish the work now or remove the dead code/placeholder instead of leaving a deferred marker (see AGENTS.md "No legacy").`,
      });
    }
  }
  return findings;
}

export function checkDocBudget(relPath, content) {
  const p = toPosix(relPath);
  // L4 cold archive documents (except docs/archive/README.md) remain read-only and exempt from doc-budget.
  if (p.startsWith('docs/archive/') && p !== 'docs/archive/README.md') return [];
  const isDocsMd = p.startsWith('docs/') && p.endsWith('.md');
  const maxLines = DOC_BUDGET_LIMITS.get(p) ?? (isDocsMd ? 500 : null);
  if (maxLines === null) return [];

  const findings = [];
  const lines = countLines(content);
  if (lines > maxLines) {
    findings.push({
      rule: 'doc-budget',
      file: p,
      line: maxLines + 1,
      message: `Document "${p}" has ${lines} lines (budget: <= ${maxLines} lines). Fix: tighten prose or split detailed reference content into a scoped doc under docs/ (see AGENTS.md).`,
    });
  }

  if (!hasYamlFrontmatterDescription(content)) {
    findings.push({
      rule: 'doc-budget',
      file: p,
      line: 1,
      message: `Document "${p}" must start with YAML frontmatter containing a "description:" sentence stating when to read it. Fix: add "---\\ndescription: Read when ...\\n---" at line 1.`,
    });
  }

  return findings;
}

function extractMarkdownLinks(content) {
  const links = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const fm = MD_FENCE_RE.exec(raw);
    if (fm) {
      const ch = fm[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const scrubbed = raw.replace(MD_INLINE_CODE_RE, '');
    MD_LINK_RE.lastIndex = 0;
    let m;
    while ((m = MD_LINK_RE.exec(scrubbed)) !== null) {
      const target = (m[1] || m[2] || '').trim();
      if (!target) continue;
      links.push({ line: i + 1, target });
    }
  }
  return links;
}

function stripLinkQueryAndFragment(target) {
  const raw = target.split('#')[0].split('?')[0];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function checkBrokenMdLinks(relPath, content, rootDir = process.cwd()) {
  const p = toPosix(relPath);
  if (!p.endsWith('.md')) return [];
  if (
    p.startsWith('docs/archive/') ||
    p.includes('/node_modules/') ||
    p.startsWith('node_modules/') ||
    p.includes('/target/') ||
    p.startsWith('target/')
  ) {
    return [];
  }

  const findings = [];
  const baseDir = path.dirname(path.join(rootDir, p));
  for (const { line, target } of extractMarkdownLinks(content)) {
    if (target.startsWith('#') || MD_EXTERNAL_SCHEME_RE.test(target)) continue;
    const clean = stripLinkQueryAndFragment(target);
    if (!clean) continue;
    const resolved = clean.startsWith('/')
      ? path.join(rootDir, clean.slice(1))
      : path.resolve(baseDir, clean);
    if (!fs.existsSync(resolved)) {
      findings.push({
        rule: 'broken-md-link',
        file: p,
        line,
        message: `Broken relative Markdown link "${target}" in "${p}". Fix: update the link to an existing file/directory or remove the stale reference (see docs/README.md).`,
      });
    }
  }
  return findings;
}

export function checkNoArchiveBacklink(relPath, content) {
  const p = toPosix(relPath);
  if (!NO_ARCHIVE_BACKLINK_FILES.has(p)) return [];

  const findings = [];
  const basePosixDir = path.posix.dirname(p);
  for (const { line, target } of extractMarkdownLinks(content)) {
    if (target.startsWith('#') || MD_EXTERNAL_SCHEME_RE.test(target)) continue;
    const clean = stripLinkQueryAndFragment(target);
    if (!clean) continue;
    const resolvedPosix = clean.startsWith('/')
      ? path.posix.normalize(clean.slice(1))
      : path.posix.normalize(path.posix.join(basePosixDir, clean));
    if (resolvedPosix === 'docs/archive' || resolvedPosix.startsWith('docs/archive/')) {
      findings.push({
        rule: 'no-archive-backlink',
        file: p,
        line,
        message: `Active entry document "${p}" must not link to cold archive "${target}". Fix: remove the archive link or point to current L1/L3 docs (docs/README.md, docs/DECISIONS.md, docs/STATUS.md).`,
      });
    }
  }
  return findings;
}

export function checkDecisionsLogIntegrity(relPath, content) {
  const p = toPosix(relPath);
  if (p !== 'docs/DECISIONS.md') return [];

  const findings = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let inTableBody = false;
  let sawHeader = false;
  let expected = 1;
  let rowCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const fm = MD_FENCE_RE.exec(raw);
    if (fm) {
      const ch = fm[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const trimmed = raw.trim();
    if (!trimmed.startsWith('|')) {
      if (inTableBody) break;
      sawHeader = false;
      continue;
    }

    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
    const first = cells[0] ?? '';

    if (!inTableBody) {
      if (first === '#') {
        sawHeader = true;
      } else if (sawHeader && /^:?-{3,}:?$/.test(first)) {
        inTableBody = true;
      }
      continue;
    }

    rowCount += 1;
    const idMatch = /^#?(\d+)$/.exec(first);
    if (!idMatch) {
      findings.push({
        rule: 'decisions-log-integrity',
        file: p,
        line: i + 1,
        message: `Invalid decision ID "${first}" in docs/DECISIONS.md (expected "#${expected}"). Fix: use strictly consecutive IDs starting at #1 and append new decisions at the bottom.`,
      });
      expected += 1;
      continue;
    }

    const num = Number(idMatch[1]);
    if (num !== expected) {
      findings.push({
        rule: 'decisions-log-integrity',
        file: p,
        line: i + 1,
        message: `Non-consecutive decision ID "#${num}" in docs/DECISIONS.md (expected "#${expected}"). Fix: never delete, reorder, or skip IDs — append new rows sequentially and mark "取代 #N" when superseding.`,
      });
    }
    expected += 1;
  }

  if (rowCount === 0) {
    findings.push({
      rule: 'decisions-log-integrity',
      file: p,
      line: 1,
      message: 'No decision rows found in docs/DECISIONS.md table. Fix: include a Markdown table with "| # | ... |" header and sequential rows starting at #1.',
    });
  }

  return findings;
}

export function checkOpenApiSync(stagedFiles) {
  const normalized = stagedFiles.map(toPosix);
  const touchedRoutes = normalized.filter((p) => SERVER_ROUTE_RE.test(p));
  if (touchedRoutes.length === 0) return [];
  if (normalized.includes('docs/openapi.json')) return [];

  return [
    {
      rule: 'openapi-sync-reminder',
      file: touchedRoutes[0],
      line: 1,
      message: `Staged server route change (${touchedRoutes.join(', ')}) without docs/openapi.json. Fix: Run 'make openapi' and stage docs/openapi.json — never hand-edit docs/openapi.json.`,
    },
  ];
}

export function checkNoRepoScreenshots(relPath) {
  const p = toPosix(relPath);
  const ext = path.extname(p).toLowerCase();
  if (!SCREENSHOT_EXTS.has(ext)) return null;
  if (ALLOWED_SCREENSHOT_PREFIXES.some((prefix) => p.startsWith(prefix))) {
    return null;
  }
  return {
    rule: 'no-repo-screenshots',
    file: p,
    line: 1,
    message: `Unarchived image/screenshot "${p}" is forbidden in the repository. Fix: move temporary screenshots outside the repo or into an artifact/tmp directory (only whitelisted public/snapshot/resource asset directories are permitted).`,
  };
}

export function checkActionsPinSha(relPath, content) {
  const p = toPosix(relPath);
  if (!WORKFLOW_FILE_RE.test(p)) return [];
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = USES_LINE_RE.exec(raw);
    if (!m) continue;

    // Strip inline comment and optional surrounding quotes
    const value = m[1].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
    if (!value) continue;
    if (value.startsWith('./') || value.startsWith('../') || value.startsWith('docker://')) {
      continue;
    }
    if (PINNED_SHA_RE.test(value)) continue;

    findings.push({
      rule: 'actions-pin-sha',
      file: p,
      line: i + 1,
      message: `Unpinned GitHub Action "${value}". Fix: pin external actions to a full 40-character lowercase commit SHA (e.g., "uses: owner/repo@<40-char-hex-sha> # v4") instead of a mutable tag or branch ref.`,
    });
  }
  return findings;
}

export function checkDiffSize({
  rootDir = process.cwd(),
  diffBase,
  maxLines = DEFAULT_MAX_DIFF_LINES,
  warnLines = DEFAULT_WARN_DIFF_LINES,
  onWarn = (msg) => console.warn(msg),
} = {}) {
  if (!diffBase) return [];
  const out = execFileSync('git', ['diff', '--numstat', diffBase], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let total = 0;
  /** @type {Array<{ file: string, lines: number }>} */
  const breakdown = [];
  for (const raw of out.split('\n')) {
    if (!raw.trim()) continue;
    const parts = raw.split('\t');
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...fileParts] = parts;
    const file = toPosix(fileParts.join('\t'));
    if (addedRaw === '-' || deletedRaw === '-') continue;
    if (isExcludedFromDiffSize(file)) continue;
    const delta = Number(addedRaw) + Number(deletedRaw);
    if (!Number.isFinite(delta) || delta <= 0) continue;
    total += delta;
    breakdown.push({ file, lines: delta });
  }

  breakdown.sort((a, b) => b.lines - a.lines);
  const top = breakdown
    .slice(0, 5)
    .map((entry) => `${entry.file} (${entry.lines})`)
    .join(', ');

  if (total > warnLines && total <= maxLines) {
    onWarn(
      `[diff-size] WARN: Effective code diff against "${diffBase}" is ${total} lines (> ${warnLines} warning threshold, <= ${maxLines} hard limit; top files: ${top}). Consider splitting into smaller reviewable slices.`,
    );
    return [];
  }

  if (total <= maxLines) return [];

  return [
    {
      rule: 'diff-size',
      file: breakdown[0]?.file ?? '.',
      line: 1,
      message: `Effective code diff against "${diffBase}" is ${total} lines (limit: <= ${maxLines} non-test, non-doc, non-generated lines; top files: ${top}). Fix: split multi-phase work into smaller mergeable slices (see AGENTS.md).`,
    },
  ];
}

export const ALLOWED_OFFICIAL_PLUGIN_DIRS = new Set([]);

export function checkOfficialPluginBoundary(rootDir = process.cwd()) {
  const pluginsDir = path.join(rootDir, 'plugins', 'plugins');
  if (!fs.existsSync(pluginsDir)) return [];
  const findings = [];
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!ALLOWED_OFFICIAL_PLUGIN_DIRS.has(entry.name)) {
      findings.push({
        rule: 'official-plugin-boundary',
        file: `plugins/plugins/${entry.name}`,
        line: 1,
        message: `Plugin directory "${entry.name}" violates official monorepo boundary (DECISIONS.md #21 / ADR-0002: official monorepo keeps only fdbase-plugin-sdk, declarative templates/themes, and lightweight examples — no first-party sidecar engines under plugins/plugins/). Fix: move external sidecars out of plugins/plugins/ to MCP, SKILL.md, or an external community plugin repository.`,
      });
    }
  }
  return findings;
}

function isFrontendOrE2eCodePath(p) {
  return (
    (p.startsWith('apps/web/src/') ||
      p.startsWith('apps/web/e2e/') ||
      p.startsWith('apps/NSH/src/')) &&
    /\.(?:[cm]?[jt]sx?|css)$/.test(p)
  );
}

function isE2eSpecPath(p) {
  return (
    (p.startsWith('apps/web/e2e/') ||
      p.startsWith('apps/NSH/e2e/') ||
      /\.spec\.[cm]?[jt]sx?$/.test(p)) &&
    /\.[cm]?[jt]sx?$/.test(p)
  );
}

export function checkDisableNeedsReason(relPath, content) {
  const p = toPosix(relPath);
  if (!isFrontendOrE2eCodePath(p)) return [];
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = DISABLE_DIRECTIVE_RE.exec(line);
    if (!m) continue;
    // Strip trailing block-comment closer `*/` before inspecting `-- <reason>`.
    const tail = m[1].replace(/\*\/\s*$/, '').trim();
    if (/--\s+\S+/.test(tail)) continue;
    findings.push({
      rule: 'disable-reason',
      file: p,
      line: i + 1,
      message: `Undocumented lint/type suppression directive. Fix: append " -- <reason>" explaining why the exception is required (e.g., "// eslint-disable-next-line rule -- reason").`,
    });
  }
  return findings;
}

export function checkNoEmptyCatch(relPath, content) {
  const p = toPosix(relPath);
  if (
    !(
      p.startsWith('apps/web/src/') ||
      p.startsWith('apps/web/e2e/') ||
      p.startsWith('apps/NSH/src/')
    ) ||
    !/\.[cm]?[jt]sx?$/.test(p)
  ) {
    return [];
  }
  const findings = [];
  EMPTY_CATCH_OPEN_RE.lastIndex = 0;
  let m;
  while ((m = EMPTY_CATCH_OPEN_RE.exec(content)) !== null) {
    const bodyStart = m.index + m[0].length;
    const closeIdx = content.indexOf('}', bodyStart);
    if (closeIdx === -1) continue;
    const body = content.slice(bodyStart, closeIdx);
    if (body.trim().length === 0) {
      const lineNum = content.slice(0, m.index).split(/\r?\n/).length;
      findings.push({
        rule: 'no-empty-catch',
        file: p,
        line: lineNum,
        message:
          'Silent empty catch block swallows errors without trace. Fix: handle/log the error or add an explicit comment explaining why ignoring it is safe.',
      });
    }
  }
  return findings;
}

export function checkNoFixedSleep(relPath, content) {
  const p = toPosix(relPath);
  if (!isE2eSpecPath(p)) return [];
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    if (WAIT_FOR_TIMEOUT_RE.test(line)) {
      findings.push({
        rule: 'fixed-sleep',
        file: p,
        line: i + 1,
        message:
          'Fixed sleep `.waitForTimeout(...)` causes flaky and slow E2E tests. Fix: wait on an explicit condition (`expect(locator).toBeVisible()`, response event, or DOM state).',
      });
    }
    if (PROMISE_SETTIMEOUT_RE.test(line)) {
      findings.push({
        rule: 'fixed-sleep',
        file: p,
        line: i + 1,
        message:
          'Fixed sleep `new Promise(... setTimeout ...)` is forbidden in E2E tests. Fix: await an explicit Playwright assertion or event.',
      });
    }
  }
  return findings;
}

export function checkNoLocatorScreenshot(relPath, content) {
  const p = toPosix(relPath);
  if (!isE2eSpecPath(p)) return [];
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    if (LOCATOR_SCREENSHOT_RE.test(line)) {
      findings.push({
        rule: 'no-locator-screenshot',
        file: p,
        line: i + 1,
        message:
          'Forbidden `locator.screenshot(...)` triggers Playwright layout stability loops that hang CI. Fix: capture `page.screenshot({ fullPage: true })` and crop in memory via tools/ui-screenshots/.',
      });
    }
    if (CLIP_SCREENSHOT_RE.test(line)) {
      findings.push({
        rule: 'no-locator-screenshot',
        file: p,
        line: i + 1,
        message:
          'Forbidden `screenshot({ clip: ... })` is prone to viewport reflow mismatches. Fix: capture `page.screenshot({ fullPage: true })` and crop in memory.',
      });
    }
  }
  return findings;
}

function parseSimpleSemver(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/, '').split(/[+-]/)[0];
  const parts = cleaned.split('.');
  if (parts.length !== 3) return null;
  const nums = parts.map((seg) => (/^\d+$/.test(seg) ? Number(seg) : Number.NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return nums;
}

function compareSimpleSemver(a, b) {
  const pa = parseSimpleSemver(a);
  const pb = parseSimpleSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function normalizeSseShapeDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (typeof doc.min_client_version === 'string' && doc.events && typeof doc.events === 'object') {
    return { min_client_version: doc.min_client_version, events: doc.events };
  }
  // Legacy unversioned flat map fallback.
  return { min_client_version: '0.0.0', events: doc };
}

export function checkSseShapeContract(prevDoc, nextDoc, file = 'docs/contracts/sse-shape.json') {
  const findings = [];
  if (
    !nextDoc ||
    typeof nextDoc !== 'object' ||
    typeof nextDoc.min_client_version !== 'string' ||
    !parseSimpleSemver(nextDoc.min_client_version) ||
    !nextDoc.events ||
    typeof nextDoc.events !== 'object'
  ) {
    return [
      {
        rule: 'sse-shape-contract',
        file,
        line: 1,
        message:
          'docs/contracts/sse-shape.json must declare a valid SemVer `min_client_version` and an `events` object.',
      },
    ];
  }

  if (!prevDoc) return findings;
  const prev = normalizeSseShapeDoc(prevDoc);
  const next = normalizeSseShapeDoc(nextDoc);
  if (!prev || !next) return findings;

  const breakingDiffs = [];
  for (const [eventName, prevFields] of Object.entries(prev.events)) {
    if (!prevFields || typeof prevFields !== 'object') continue;
    const nextFields = next.events[eventName];
    if (!nextFields || typeof nextFields !== 'object') {
      breakingDiffs.push(`removed event "${eventName}"`);
      continue;
    }
    for (const [field, prevType] of Object.entries(prevFields)) {
      if (!(field in nextFields)) {
        breakingDiffs.push(`removed field "${eventName}.${field}"`);
      } else if (nextFields[field] !== prevType) {
        breakingDiffs.push(
          `changed type of "${eventName}.${field}" (${prevType} -> ${nextFields[field]})`,
        );
      }
    }
  }

  if (breakingDiffs.length > 0) {
    const cmp = compareSimpleSemver(next.min_client_version, prev.min_client_version);
    if (cmp === null || cmp <= 0) {
      findings.push({
        rule: 'sse-shape-contract',
        file,
        line: 1,
        message: `Breaking SSE wire change (${breakingDiffs.slice(0, 3).join(', ')}) rejected without bumping min_client_version (previous: ${prev.min_client_version}, current: ${next.min_client_version}). Fix: bump min_client_version in docs/contracts/sse-shape.json or keep fields additive.`,
      });
    }
  }

  return findings;
}

function lineNumberAt(content, offset) {
  let line = 1;
  const end = Math.min(offset, content.length);
  for (let i = 0; i < end; i++) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function hasDisableNextLine(origLines, lineNum, ruleName) {
  if (lineNum < 2) return false;
  const prev = origLines[lineNum - 2] ?? '';
  const m = /(?:\/\/|\/\*)\s*repo-lint-disable-next-line\s+([^*\r\n]+)/.exec(prev);
  if (!m) return false;
  const tokens = m[1].trim().split(/[\s,]+/);
  return tokens.includes(ruleName);
}

function findSameLineQuoteEnd(src, startIdx, quote) {
  const len = src.length;
  let j = startIdx + 1;
  while (j < len) {
    const ch = src[j];
    if (ch === '\\' && j + 1 < len) {
      j += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === quote) return j;
    j += 1;
  }
  return -1;
}

function isJsStringStart(src, i) {
  const ch = src[i];
  return ch === '"' || (ch === "'" && !(i > 0 && /[A-Za-z0-9_$]/.test(src[i - 1])));
}

/**
 * Advances past JS string/template-literal tokens when scanning TSX/JS.
 * Returns the next index if consumed, or -1 if `src[i]` is normal code.
 */
function skipJsLiteralOrTemplateToken(src, i, state) {
  const len = src.length;
  const ch = src[i];
  const next = i + 1 < len ? src[i + 1] : '';

  if (state.inTemplate) {
    if (ch === '\\' && i + 1 < len) return i + 2;
    if (ch === '`') {
      state.inTemplate = false;
      return i + 1;
    }
    if (ch === '$' && next === '{') {
      state.templateBraceStack.push(1);
      state.inTemplate = false;
      return i + 2;
    }
    return i + 1;
  }

  if (isJsStringStart(src, i)) {
    const end = findSameLineQuoteEnd(src, i, ch);
    if (end !== -1) return end + 1;
    return -1;
  }

  if (ch === '`' && src.indexOf('`', i + 1) !== -1) {
    state.inTemplate = true;
    return i + 1;
  }

  if (state.templateBraceStack.length > 0) {
    if (ch === '{') {
      state.templateBraceStack[state.templateBraceStack.length - 1] += 1;
      return i + 1;
    }
    if (ch === '}') {
      state.templateBraceStack[state.templateBraceStack.length - 1] -= 1;
      if (state.templateBraceStack[state.templateBraceStack.length - 1] === 0) {
        state.templateBraceStack.pop();
        state.inTemplate = true;
      }
      return i + 1;
    }
  }

  return -1;
}

function spaceOutPreservingNewlines(src, start, end) {
  let res = '';
  for (let i = start; i < end; i++) {
    const ch = src[i];
    res += ch === '\n' || ch === '\r' ? ch : ' ';
  }
  return res;
}

/**
 * Strips `//` line comments and `/* ... *\/` block comments from JS/TS/TSX
 * while preserving exact string length, character offsets, and line numbers.
 */
function stripJsCommentsPreservingLines(content) {
  const out = [];
  const len = content.length;
  const state = { inTemplate: false, templateBraceStack: [] };
  let i = 0;

  while (i < len) {
    const litNext = skipJsLiteralOrTemplateToken(content, i, state);
    if (litNext >= 0) {
      out.push(content.slice(i, litNext));
      i = litNext;
      continue;
    }

    const ch = content[i];
    const next = i + 1 < len ? content[i + 1] : '';

    // Line comment `// ...` (avoid stripping URL scheme `://` in JSX text)
    if (ch === '/' && next === '/' && !(i > 0 && content[i - 1] === ':')) {
      let j = i + 2;
      while (j < len && content[j] !== '\n' && content[j] !== '\r') j += 1;
      out.push(' '.repeat(j - i));
      i = j;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < len) {
        if (content[j] === '*' && j + 1 < len && content[j + 1] === '/') {
          j += 2;
          break;
        }
        j += 1;
      }
      out.push(spaceOutPreservingNewlines(content, i, j));
      i = j;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Consumes a brace-balanced `{ ... }` expression in comment-stripped TSX,
 * respecting strings, template literals, and nested `${...}` / `{...}`.
 */
function consumeJsxBraceExpr(src, openBraceIndex) {
  const len = src.length;
  if (openBraceIndex >= len || src[openBraceIndex] !== '{') return null;

  let i = openBraceIndex + 1;
  let depth = 1;
  const state = { inTemplate: false, templateBraceStack: [] };

  while (i < len) {
    const litNext = skipJsLiteralOrTemplateToken(src, i, state);
    if (litNext >= 0) {
      i = litNext;
      continue;
    }
    if (src[i] === '{') {
      depth += 1;
    } else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          inner: src.slice(openBraceIndex + 1, i),
          innerStart: openBraceIndex + 1,
          endIndex: i + 1,
        };
      }
    }
    i += 1;
  }

  return null;
}

function parseJsxTagAttrs(src, startIndex) {
  const len = src.length;
  const attrs = new Map();
  let j = startIndex;

  while (j < len) {
    while (j < len && /\s/.test(src[j])) j += 1;
    if (j >= len) return null;

    if (src[j] === '>') return { attrs, endIndex: j + 1 };
    if (src[j] === '/' && j + 1 < len && src[j + 1] === '>') {
      return { attrs, endIndex: j + 2 };
    }

    if (src[j] === '{') {
      const expr = consumeJsxBraceExpr(src, j);
      if (!expr) return null;
      j = expr.endIndex;
      continue;
    }

    const nameMatch = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(src.slice(j));
    if (!nameMatch) return null;

    const attrName = nameMatch[0];
    const attrStart = j;
    j += attrName.length;
    while (j < len && /\s/.test(src[j])) j += 1;

    if (j < len && src[j] === '=') {
      j += 1;
      while (j < len && /\s/.test(src[j])) j += 1;
      if (j >= len) return null;

      if (src[j] === '{') {
        const expr = consumeJsxBraceExpr(src, j);
        if (!expr) return null;
        attrs.set(attrName, {
          kind: 'expr',
          value: expr.inner,
          valueStart: expr.innerStart,
          attrStart,
        });
        j = expr.endIndex;
      } else if (src[j] === '"' || src[j] === "'") {
        const quote = src[j];
        const strStart = j + 1;
        j += 1;
        while (j < len && src[j] !== quote) {
          if (src[j] === '\\' && j + 1 < len) j += 2;
          else j += 1;
        }
        attrs.set(attrName, {
          kind: 'string',
          value: src.slice(strStart, j),
          valueStart: strStart,
          attrStart,
        });
        if (j < len) j += 1;
      } else {
        return null;
      }
    } else {
      attrs.set(attrName, { kind: 'boolean', value: true, valueStart: attrStart, attrStart });
    }
  }

  return null;
}

function findTriggerOnPressAttrs(triggerSrc) {
  const results = [];
  const len = triggerSrc.length;
  const state = { inTemplate: false, templateBraceStack: [] };
  let i = 0;

  while (i < len) {
    const litNext = skipJsLiteralOrTemplateToken(triggerSrc, i, state);
    if (litNext >= 0) {
      i = litNext;
      continue;
    }

    if (
      triggerSrc.startsWith('onPress', i) &&
      !(i > 0 && /[A-Za-z0-9_$-]/.test(triggerSrc[i - 1])) &&
      !/[A-Za-z0-9_$-]/.test(triggerSrc[i + 7] ?? '')
    ) {
      let j = i + 7;
      while (j < len && /\s/.test(triggerSrc[j])) j += 1;
      if (j < len && triggerSrc[j] === '=') {
        j += 1;
        while (j < len && /\s/.test(triggerSrc[j])) j += 1;
        if (j < len && triggerSrc[j] === '{') {
          const expr = consumeJsxBraceExpr(triggerSrc, j);
          if (expr) {
            results.push({ attrStart: i, ...expr });
            i = expr.endIndex;
            continue;
          }
        }
        results.push({ attrStart: i, inner: '', innerStart: j, endIndex: j });
        i = j;
        continue;
      }
    }

    i += 1;
  }

  return results;
}

export function checkNshNoPopoverTriggerOnPress(relPath, content) {
  const p = toPosix(relPath);
  if (
    !NSH_POPOVER_SOURCE_RE.test(p) ||
    isTestSourcePath(p) ||
    /TestHarness\.tsx$/.test(p)
  ) {
    return [];
  }
  if (!content.includes('<Popover')) return [];

  const findings = [];
  const origLines = content.split(/\r?\n/);
  const stripped = stripJsCommentsPreservingLines(content);
  const len = stripped.length;
  const state = { inTemplate: false, templateBraceStack: [] };
  let i = 0;

  while (i < len) {
    const litNext = skipJsLiteralOrTemplateToken(stripped, i, state);
    if (litNext >= 0) {
      i = litNext;
      continue;
    }

    if (
      stripped.startsWith('<Popover', i) &&
      !(i > 0 && /[A-Za-z0-9_$.]/.test(stripped[i - 1])) &&
      i + 8 < len &&
      /[\s/>]/.test(stripped[i + 8])
    ) {
      const popoverLine = lineNumberAt(content, i);
      const parsed = parseJsxTagAttrs(stripped, i + 8);
      if (parsed) {
        const onOpenChangeAttr = parsed.attrs.get('onOpenChange');
        const triggerAttr = parsed.attrs.get('trigger');
        if (
          onOpenChangeAttr &&
          onOpenChangeAttr.kind !== 'boolean' &&
          triggerAttr?.kind === 'expr'
        ) {
          const triggerLine = lineNumberAt(content, triggerAttr.attrStart);
          for (const onPressAttr of findTriggerOnPressAttrs(triggerAttr.value)) {
            const absOffset = triggerAttr.valueStart + onPressAttr.attrStart;
            const onPressLine = lineNumberAt(content, absOffset);
            if (
              hasDisableNextLine(origLines, onPressLine, 'nsh-no-popover-trigger-onpress') ||
              hasDisableNextLine(origLines, triggerLine, 'nsh-no-popover-trigger-onpress') ||
              hasDisableNextLine(origLines, popoverLine, 'nsh-no-popover-trigger-onpress')
            ) {
              continue;
            }
            findings.push({
              rule: 'nsh-no-popover-trigger-onpress',
              file: p,
              line: onPressLine,
              message: `<Popover> with onOpenChange must not attach onPress on its trigger element — clicking fires both onPress and Popover's built-in toggle in the same frame, causing a Double-Toggle deadlock (false -> true -> false). Fix: remove onPress from the trigger element and let Popover.onOpenChange solely control open state (or opt out with "// repo-lint-disable-next-line nsh-no-popover-trigger-onpress" only if strictly required).`,
            });
          }
        }
        i = parsed.endIndex;
        continue;
      }
      i += 8;
      continue;
    }

    i += 1;
  }

  return findings;
}

export function checkWhatsNewBudget(relPath, content) {
  const p = toPosix(relPath);
  if (p !== 'apps/web/src/shell/announcements.json') return [];
  const findings = [];
  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > MAX_WHATS_NEW_BYTES) {
    findings.push({
      rule: 'whats-new-budget',
      file: p,
      line: 1,
      message: `What's New payload "${p}" is ${byteLen} bytes (limit: <= ${MAX_WHATS_NEW_BYTES} bytes / 300 KiB). Fix: keep only the latest release announcement and trim inline media.`,
    });
  }
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed.announcements) && parsed.announcements.length > 1) {
      findings.push({
        rule: 'whats-new-budget',
        file: p,
        line: 1,
        message: `What's New file "${p}" contains ${parsed.announcements.length} entries (limit: <= 1 latest announcement). Fix: keep only the newest announcement entry.`,
      });
    }
  } catch (err) {
    findings.push({
      rule: 'whats-new-budget',
      file: p,
      line: 1,
      message: `Invalid JSON in "${p}": ${err.message}`,
    });
  }
  return findings;
}

const RAW_PROMPT_MARKER_RE =
  /<(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)>|BEGIN CONVERSATION TRANSCRIPT/;

export function checkNoRawPromptInDocs(relPath, content) {
  const p = toPosix(relPath);
  if (!p.endsWith('.md')) return [];
  if (p.startsWith('docs/archive/')) return [];
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (RAW_PROMPT_MARKER_RE.test(lines[i])) {
      findings.push({
        rule: 'docs-raw-prompt',
        file: p,
        line: i + 1,
        message:
          'Raw agent prompt/transcript envelope marker found in public Markdown documentation. Fix: summarize the requirement or decision in plain prose without pasting raw chat envelopes.',
      });
    }
  }
  return findings;
}

export function checkNshNoEmojiInUi(relPath, content) {
  const p = toPosix(relPath);
  if (
    !NSH_UI_SOURCE_RE.test(p) ||
    isTestSourcePath(p) ||
    /TestHarness\.tsx$/.test(p)
  ) {
    return [];
  }
  if (!NSH_EMOJI_OR_GLYPH_TEST_RE.test(content)) return [];

  const findings = [];
  const origLines = content.split(/\r?\n/);
  const stripped = stripJsCommentsPreservingLines(content);
  const lines = stripped.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (hasDisableNextLine(origLines, lineNum, 'nsh-no-emoji-in-ui')) continue;

    NSH_EMOJI_OR_GLYPH_RE.lastIndex = 0;
    const matches = [...lines[i].matchAll(NSH_EMOJI_OR_GLYPH_RE)];
    if (matches.length === 0) continue;

    const unique = [...new Set(matches.map((m) => m[0]))];
    const formatted = unique
      .map((g) => `"${g}" (U+${g.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`)
      .join(', ');
    findings.push({
      rule: 'nsh-no-emoji-in-ui',
      file: p,
      line: lineNum,
      message: `Forbidden emoji or raw Unicode UI glyph ${formatted} in NSH UI source. Fix: Use monochrome <ToneIcon name='...' /> instead (see docs/design/visual-language.md and apps/NSH/AGENTS.md; opt out only if strictly needed with "// repo-lint-disable-next-line nsh-no-emoji-in-ui").`,
    });
  }
  return findings;
}

export function lintRepo({
  rootDir = process.cwd(),
  staged = false,
  diffBase = null,
  maxDiffLines = DEFAULT_MAX_DIFF_LINES,
  warnDiffLines = DEFAULT_WARN_DIFF_LINES,
  onWarn,
} = {}) {
  let files;
  let useGitDiffForTodo = false;
  try {
    files = listFilesViaGit(rootDir, staged);
    useGitDiffForTodo = staged;
  } catch {
    files = listFilesViaFs(rootDir);
  }

  const findings = [];
  const todoCandidateFiles = [];

  for (const relPath of files) {
    const secretHit = checkSecretFile(relPath);
    if (secretHit) {
      findings.push(secretHit);
      continue;
    }

    const screenshotHit = checkNoRepoScreenshots(relPath);
    if (screenshotHit) {
      findings.push(screenshotHit);
      continue;
    }

    if (isBinaryPath(relPath)) continue;
    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;

    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) continue; // skip binary blobs
    const content = buf.toString('utf8');

    findings.push(...checkNoBidiUnicode(relPath, content), ...checkNoRawHex(relPath, content), ...checkNoHardcodedFontSize(relPath, content), ...checkNshFontWeightGuardrails(relPath, content));
    findings.push(...checkNoTransitionAll(relPath, content));
    findings.push(...checkNoNativeDialogs(relPath, content));
    findings.push(...checkNoCrossModDep(relPath, content));
    findings.push(...checkNoSqliteDep(relPath, content));
    findings.push(...checkAllowNeedsReason(relPath, content));
    findings.push(...checkDocBudget(relPath, content));
    findings.push(...checkBrokenMdLinks(relPath, content, rootDir));
    findings.push(...checkNoArchiveBacklink(relPath, content));
    findings.push(...checkDecisionsLogIntegrity(relPath, content));
    findings.push(...checkActionsPinSha(relPath, content));
    findings.push(...checkNoEmptyCatch(relPath, content));
    findings.push(...checkNoLocatorScreenshot(relPath, content));
    findings.push(...checkWhatsNewBudget(relPath, content));
    findings.push(...checkNshNoPopoverTriggerOnPress(relPath, content));
    findings.push(...checkNshNoEmojiInUi(relPath, content));
    findings.push(...checkNoRawPromptInDocs(relPath, content));

    const disableHits = checkDisableNeedsReason(relPath, content);
    const disableCap = LEGACY_DISABLE_REASON_CAPS[relPath] ?? 0;
    if (disableHits.length > disableCap) {
      findings.push(...disableHits.slice(disableCap));
    }

    const sleepHits = checkNoFixedSleep(relPath, content);
    const sleepCap = LEGACY_FIXED_SLEEP_CAPS[relPath] ?? 0;
    if (sleepHits.length > sleepCap) {
      findings.push(...sleepHits.slice(sleepCap));
    }

    if (relPath === 'docs/contracts/sse-shape.json') {
      try {
        const nextDoc = JSON.parse(content);
        let prevDoc = null;
        try {
          const prevRaw = execFileSync('git', ['show', 'HEAD:docs/contracts/sse-shape.json'], {
            cwd: rootDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          prevDoc = JSON.parse(prevRaw);
        } catch {
          // No git HEAD baseline (e.g. temp dir test or initial commit).
        }
        findings.push(...checkSseShapeContract(prevDoc, nextDoc, relPath));
      } catch (err) {
        findings.push({
          rule: 'sse-shape-contract',
          file: relPath,
          line: 1,
          message: `Invalid JSON in docs/contracts/sse-shape.json: ${err.message}`,
        });
      }
    }

    if (isProdSourcePath(relPath)) {
      if (useGitDiffForTodo) {
        todoCandidateFiles.push(relPath);
      } else {
        findings.push(...checkNoTodoMarker(relPath, content));
      }
    }
  }

  if (useGitDiffForTodo && todoCandidateFiles.length > 0) {
    const addedByFile = getStagedAddedLines(rootDir, todoCandidateFiles);
    for (const [relPath, addedLines] of addedByFile.entries()) {
      findings.push(...checkNoTodoMarker(relPath, '', addedLines));
    }
  }

  if (staged) {
    let openApiCheckFiles = files;
    try {
      const out = execFileSync(
        'git',
        ['diff', '--cached', '-M', '--name-only', '--diff-filter=ACM', '-z'],
        {
          cwd: rootDir,
          encoding: 'utf8',
          maxBuffer: GIT_MAX_BUFFER,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      openApiCheckFiles = out
        .split('\0')
        .filter(Boolean)
        .map(toPosix);
    } catch {
      // Fallback to all staged files outside git or on error.
    }
    findings.push(...checkOpenApiSync(openApiCheckFiles));
  }

  findings.push(...lintSqlOwnership({ rootDir }));
  findings.push(...lintMigrationsDir(path.join(rootDir, 'server', 'migrations'), { rootDir }));
  findings.push(...lintFileSizeRatchet({ rootDir }).filter((f) => !staged || files.includes(f.file)));
  findings.push(...checkApiClientSync(rootDir));
  findings.push(...checkOfficialPluginBoundary(rootDir));
  findings.push(...runIosDesignLint({ rootDir, checkTokenLiterals: false }).findings);

  if (diffBase) {
    findings.push(
      ...checkDiffSize({
        rootDir,
        diffBase,
        maxLines: maxDiffLines,
        warnLines: warnDiffLines,
        ...(onWarn ? { onWarn } : {}),
      }),
    );
  }

  return findings;
}

function parseCliArgs(argv) {
  let staged = false;
  let diffBase = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--staged') {
      staged = true;
    } else if (arg === '--diff-base') {
      diffBase = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--diff-base=')) {
      diffBase = arg.slice('--diff-base='.length);
    }
  }
  return { staged, diffBase };
}

function main() {
  const { staged, diffBase } = parseCliArgs(process.argv.slice(2));
  const started = performance.now();
  const findings = lintRepo({ rootDir: process.cwd(), staged, diffBase });
  const elapsedMs = Math.round(performance.now() - started);

  if (findings.length === 0) {
    const mode = staged ? 'staged' : 'full-repo';
    console.log(`repo-lint (${mode}): ok (${elapsedMs}ms)`);
    return;
  }

  for (const f of findings) {
    console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
  }
  console.error(
    `\nrepo-lint failed with ${findings.length} violation(s) (${elapsedMs}ms).`,
  );
  process.exit(1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
