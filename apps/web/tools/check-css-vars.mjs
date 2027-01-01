#!/usr/bin/env node
/**
 * Fails when any stylesheet under `apps/web/src/` references an undefined CSS
 * custom property via `var(--foo)`.
 *
 * Collects:
 * 1. All custom property declarations (`--foo:`) across `apps/web/src/**\/*.css`.
 * 2. Dynamic custom properties set via JS/TS (`'--foo'` in `apps/web/src/**\/*.{ts,tsx}`).
 * 3. Documented `@base-ui/react` runtime positioning/indicator variables.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SCRIPT_DIR, '..');
const SRC_ROOT = resolve(WEB_ROOT, 'src');

export const BASE_UI_RUNTIME_VARS = new Set([
  '--available-height',
  '--available-width',
  '--anchor-width',
  '--anchor-height',
  '--transform-origin',
  '--positioner-width',
  '--positioner-height',
  '--active-tab-width',
  '--active-tab-height',
  '--active-tab-left',
  '--active-tab-top',
]);

function walkFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function stripCssComments(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    '\n'.repeat((match.match(/\n/g) ?? []).length),
  );
}

export function findUndefinedCssVars(srcRoot = SRC_ROOT) {
  const cssFiles = walkFiles(srcRoot, ['.css']).sort();
  const tsFiles = walkFiles(srcRoot, ['.ts', '.tsx']).sort();

  const defined = new Set(BASE_UI_RUNTIME_VARS);
  const cssTexts = new Map();

  for (const file of cssFiles) {
    const stripped = stripCssComments(readFileSync(file, 'utf8'));
    cssTexts.set(file, stripped);
    for (const match of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      defined.add(match[1]);
    }
  }

  for (const file of tsFiles) {
    if (/\.(?:test|spec)\.[cm]?tsx?$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/['"`](--[a-zA-Z0-9_-]+)['"`]/g)) {
      defined.add(match[1]);
    }
  }

  const violations = [];
  for (const [file, stripped] of cssTexts.entries()) {
    const lines = stripped.split('\n');
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,|\s*\))/g)) {
        const varName = match[1];
        if (!defined.has(varName)) {
          violations.push({
            file: relative(WEB_ROOT, file),
            line: idx + 1,
            varName,
          });
        }
      }
    }
  }

  return violations;
}

const isCli =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const violations = findUndefinedCssVars();
  if (violations.length > 0) {
    console.error(
      `[check-css-vars] Found ${violations.length} undefined CSS custom propert${violations.length === 1 ? 'y' : 'ies'}:`,
    );
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: var(${v.varName}) is not defined`);
    }
    console.error(
      'Fix: Replace with a token from apps/web/src/styles/theme.css or declare the custom property.',
    );
    process.exit(1);
  }
  console.log('[check-css-vars] ok (0 undefined CSS custom properties)');
}
