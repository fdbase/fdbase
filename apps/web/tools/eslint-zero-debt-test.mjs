import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { scanDirectory } from './design-values-tsx.mjs';
import { fdbasePlugin } from './eslint-fdbase-rules.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(TOOLS_DIR, '..');
const SRC_DIR = path.resolve(WEB_DIR, 'src');
const PRIMITIVES_DIR = path.resolve(SRC_DIR, 'primitives');
const HOOKS_DIR = path.resolve(SRC_DIR, 'hooks');
const ESLINT_CONFIG_PATH = path.resolve(WEB_DIR, 'eslint.config.js');

const REQUIRED_RULE_KEYS = [
  'no-fetch-in-views',
  'base-ui-outside-primitives',
  'no-static-inline-style',
  'no-native-control-bypass',
  'no-scattered-loading-booleans',
];

const REQUIRED_PRIMITIVES = [
  'Dialog.tsx',
  'Sheet.tsx',
  'Menu.tsx',
  'Select.tsx',
  'Text.tsx',
  'PageFrame.tsx',
  'index.ts',
];

const REQUIRED_HOOKS = [
  'useTables.ts',
  'useSettings.ts',
  'useChatCanvas.ts',
  'useKb.ts',
  'useApprovals.ts',
  'useSplitCard.ts',
];

const BASE_UI_SPECIFIER_RE =
  /(?:from\s+|import\s*\(\s*|import\s+)['"]@base-ui\/react(?:\/[^'"]*)?['"]/g;

function collectTsFiles(rootDir, excludedDir) {
  const results = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (excludedDir && fullPath === excludedDir) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(fullPath);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx)$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
      ) {
        results.push(fullPath);
      }
    }
  }
  walk(rootDir);
  return results;
}

describe('T24 Zero-Debt ESLint & Architecture Ratchet Lock', () => {
  it('1. web/eslint.config.js SHRINK_ONLY_ALLOWLIST contains all 5 rules with strictly empty arrays', () => {
    const configSource = fs.readFileSync(ESLINT_CONFIG_PATH, 'utf8');
    const match = configSource.match(
      /const\s+SHRINK_ONLY_ALLOWLIST\s*=\s*(\{[\s\S]*?\});/,
    );
    assert.ok(
      match,
      'Could not find `const SHRINK_ONLY_ALLOWLIST = { ... };` in web/eslint.config.js',
    );

    const allowlist = new Function(`return (${match[1]});`)();
    assert.equal(
      typeof allowlist,
      'object',
      'SHRINK_ONLY_ALLOWLIST must evaluate to an object',
    );
    assert.notEqual(allowlist, null);

    for (const ruleKey of REQUIRED_RULE_KEYS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(fdbasePlugin.rules, ruleKey),
        `fdbasePlugin.rules is missing required rule "${ruleKey}"`,
      );
      assert.ok(
        Object.prototype.hasOwnProperty.call(allowlist, ruleKey),
        `SHRINK_ONLY_ALLOWLIST is missing required rule key "${ruleKey}"`,
      );
      assert.ok(
        Array.isArray(allowlist[ruleKey]),
        `SHRINK_ONLY_ALLOWLIST["${ruleKey}"] must be an array`,
      );
      assert.equal(
        allowlist[ruleKey].length,
        0,
        `SHRINK_ONLY_ALLOWLIST["${ruleKey}"] must stay strictly empty (got ${JSON.stringify(allowlist[ruleKey])})`,
      );
    }

    for (const [key, entries] of Object.entries(allowlist)) {
      assert.ok(
        Array.isArray(entries) && entries.length === 0,
        `Every SHRINK_ONLY_ALLOWLIST entry must be empty; "${key}" has ${Array.isArray(entries) ? entries.length : typeof entries}`,
      );
    }
  });

  it('2. zero direct @base-ui/react imports or exports outside web/src/primitives/', () => {
    const files = collectTsFiles(SRC_DIR, PRIMITIVES_DIR);
    assert.ok(
      files.length > 0,
      'Expected TypeScript source files under web/src/ outside primitives/',
    );

    const violations = [];
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      BASE_UI_SPECIFIER_RE.lastIndex = 0;
      let m;
      while ((m = BASE_UI_SPECIFIER_RE.exec(content)) !== null) {
        const line = content.slice(0, m.index).split('\n').length;
        const rel = path.relative(WEB_DIR, filePath).split(path.sep).join('/');
        violations.push(`${rel}:${line} -> ${m[0]}`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found forbidden @base-ui/react specifier(s) outside web/src/primitives/:\n${violations.join('\n')}`,
    );
  });

  it('3. architecture completeness lock: all Tone UI primitives and extracted view hooks exist', () => {
    for (const fileName of REQUIRED_PRIMITIVES) {
      const fullPath = path.join(PRIMITIVES_DIR, fileName);
      assert.ok(
        fs.existsSync(fullPath) && fs.statSync(fullPath).isFile(),
        `Missing required Tone UI primitive: web/src/primitives/${fileName}`,
      );
      assert.ok(
        fs.statSync(fullPath).size > 0,
        `Tone UI primitive must not be empty: web/src/primitives/${fileName}`,
      );
    }

    for (const fileName of REQUIRED_HOOKS) {
      const fullPath = path.join(HOOKS_DIR, fileName);
      assert.ok(
        fs.existsSync(fullPath) && fs.statSync(fullPath).isFile(),
        `Missing required extracted view hook: web/src/hooks/${fileName}`,
      );
      assert.ok(
        fs.statSync(fullPath).size > 0,
        `Extracted view hook must not be empty: web/src/hooks/${fileName}`,
      );
    }
  });

  it('4. negative ESLint rule enforcement rejects all 5 synthetic bad snippets with actionable Fix: messages', async () => {
    const eslint = new ESLint({
      cwd: WEB_DIR,
      overrideConfigFile: ESLINT_CONFIG_PATH,
    });

    const cases = [
      {
        relPath: 'src/views/BadFetchView.tsx',
        expectedRule: 'fdbase/no-fetch-in-views',
        code: [
          'export function BadFetchView() {',
          "  void fetch('/api/v1/spaces');",
          '  return <div />;',
          '}',
          '',
        ].join('\n'),
      },
      {
        relPath: 'src/views/BadBaseUiView.tsx',
        expectedRule: 'fdbase/base-ui-outside-primitives',
        code: [
          "import { Dialog } from '@base-ui/react/dialog';",
          'export function BadBaseUiView() {',
          '  return <Dialog.Root />;',
          '}',
          '',
        ].join('\n'),
      },
      {
        relPath: 'src/views/BadStyleView.tsx',
        expectedRule: 'fdbase/no-static-inline-style',
        code: [
          'export function BadStyleView() {',
          "  return <div style={{ padding: '8px' }} />;",
          '}',
          '',
        ].join('\n'),
      },
      {
        relPath: 'src/views/BadDialogView.tsx',
        expectedRule: 'fdbase/no-native-control-bypass',
        code: [
          'export function BadDialogView() {',
          "  window.confirm('delete?');",
          '  return <div />;',
          '}',
          '',
        ].join('\n'),
      },
      {
        relPath: 'src/views/BadBooleansView.tsx',
        expectedRule: 'fdbase/no-scattered-loading-booleans',
        code: [
          "import { useState } from 'react';",
          'export function BadBooleansView() {',
          '  const [loading, setLoading] = useState(false);',
          '  const [saving, setSaving] = useState(false);',
          '  const [deleting, setDeleting] = useState(false);',
          '  return (',
          '    <button type="button" onClick={() => { setLoading(true); setSaving(true); setDeleting(true); }}>',
          '      {String(loading || saving || deleting)}',
          '    </button>',
          '  );',
          '}',
          '',
        ].join('\n'),
      },
    ];

    for (const tc of cases) {
      const results = await eslint.lintText(tc.code, {
        filePath: path.join(WEB_DIR, tc.relPath),
      });
      assert.equal(results.length, 1, `Expected 1 ESLint result for ${tc.relPath}`);

      const matching = results[0].messages.filter(
        (m) => m.ruleId === tc.expectedRule,
      );
      assert.ok(
        matching.length >= 1,
        `Expected ${tc.expectedRule} violation for ${tc.relPath}, got: ${JSON.stringify(results[0].messages)}`,
      );
      for (const msg of matching) {
        assert.equal(
          msg.severity,
          2,
          `Expected severity 2 (error) for ${tc.expectedRule} on ${tc.relPath}`,
        );
        assert.match(
          msg.message,
          /Fix:/,
          `Expected actionable "Fix:" guidance in ${tc.expectedRule} message, got: ${msg.message}`,
        );
      }
    }
  });

  it('5. design-values-tsx reports zero violations on real web/src', () => {
    const violations = scanDirectory(SRC_DIR);
    assert.equal(
      violations.length,
      0,
      `Expected 0 design-values-tsx violations in web/src, got ${violations.length}:\n${violations
        .map((v) => `[${v.rule}] ${v.file}:${v.line} — ${v.message}`)
        .join('\n')}`,
    );
  });
});
