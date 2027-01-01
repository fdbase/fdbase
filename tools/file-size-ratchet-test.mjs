import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_PROD_LINES,
  LEGACY_BASELINES,
  MONOREPO_SCOPES,
  collectScopeFiles,
  countRustProdLines,
  lintFileSizeRatchet,
} from './file-size-ratchet.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'fdbase-ratchet-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('countRustProdLines counts lines before top-level #[cfg(test)] and trims trailing blanks', () => {
  assert.equal(countRustProdLines(''), 0);
  assert.equal(countRustProdLines('fn a() {}\nfn b() {}\n\n'), 2);

  const withTests = [
    'pub fn one() {}',
    'pub fn two() {}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    fn t() {}',
    '}',
    '',
  ].join('\n');
  assert.equal(countRustProdLines(withTests), 2);

  const testsOnly = '#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n';
  assert.equal(countRustProdLines(testsOnly), 0);
});

test('LEGACY_BASELINES has zero exemptions for T25 refactored modules and gateway', () => {
  assert.equal(DEFAULT_MAX_PROD_LINES, 900);
  assert.equal(
    Object.prototype.hasOwnProperty.call(LEGACY_BASELINES, 'server/crates/fdbase-ext/src/wire.rs'),
    false,
    'wire.rs is <= 900 prod lines and must not remain in LEGACY_BASELINES',
  );
  for (const key of Object.keys(LEGACY_BASELINES)) {
    assert.ok(!key.includes('fdbase-mod-chat'), `unexpected exemption: ${key}`);
    assert.ok(!key.includes('fdbase-mod-tables'), `unexpected exemption: ${key}`);
    assert.ok(!key.includes('fdbase-mod-kb'), `unexpected exemption: ${key}`);
    assert.ok(!key.includes('gateway'), `unexpected exemption: ${key}`);
  }
});

test('lintFileSizeRatchet enforces maxProdLines and shrink-only legacy baselines', () => {
  const dir = makeTempDir();
  try {
    // Under limit (with huge #[cfg(test)] block that should not count)
    writeFile(
      dir,
      'server/crates/fdbase-mod-chat/src/small.rs',
      `${'pub fn ok() {}\n'.repeat(20)}\n#[cfg(test)]\nmod tests {\n${'    // t\n'.repeat(200)}}\n`,
    );
    // Over limit without baseline -> must fail
    writeFile(dir, 'server/crates/fdbase-mod-kb/src/oversize.rs', 'pub fn big() {}\n'.repeat(35));
    // Legacy file within shrink-only baseline -> passes
    writeFile(dir, 'server/crates/fdbase-core/src/legacy_ok.rs', 'pub fn leg() {}\n'.repeat(40));
    // Legacy file exceeding shrink-only baseline -> must fail
    writeFile(dir, 'server/crates/fdbase-core/src/legacy_grew.rs', 'pub fn leg() {}\n'.repeat(46));
    // Vendored ZeroClaw upstream file > limit -> exempt per ADR-0007 §2
    writeFile(
      dir,
      'server/crates/fdbase-agent-zeroclaw/src/upstream/loop_.rs',
      'pub fn up() {}\n'.repeat(45),
    );
    // FDBase bridge file inside fdbase-agent-zeroclaw > limit -> MUST fail
    writeFile(
      dir,
      'server/crates/fdbase-agent-zeroclaw/src/bridge/adapter.rs',
      'pub fn br() {}\n'.repeat(35),
    );

    const findings = lintFileSizeRatchet({
      rootDir: dir,
      maxProdLines: 30,
      baselines: {
        'server/crates/fdbase-core/src/legacy_ok.rs': 45,
        'server/crates/fdbase-core/src/legacy_grew.rs': 45,
      },
    });

    assert.equal(findings.length, 3);
    const byFile = new Map(findings.map((f) => [f.file, f]));

    const oversize = byFile.get('server/crates/fdbase-mod-kb/src/oversize.rs');
    assert.ok(oversize);
    assert.equal(oversize.prodLines, 35);
    assert.equal(oversize.limit, 30);
    assert.match(oversize.message, /Fix:/);

    const grew = byFile.get('server/crates/fdbase-core/src/legacy_grew.rs');
    assert.ok(grew);
    assert.equal(grew.prodLines, 46);
    assert.equal(grew.limit, 45);
    assert.match(grew.message, /shrink-only baseline/);

    const bridgeOversize = byFile.get('server/crates/fdbase-agent-zeroclaw/src/bridge/adapter.rs');
    assert.ok(bridgeOversize);
    assert.equal(bridgeOversize.prodLines, 35);
    assert.equal(bridgeOversize.limit, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('countRustProdLines keeps counting prod lines after mid-file #[cfg(test)] items and handles strings/chars/lifetimes/comments', () => {
  const src = [
    'pub fn before<\'a>(x: &\'a str) -> &\'a str { x }',
    '',
    '#[cfg(test)]',
    'use crate::test_support::{alpha, beta};',
    '',
    '#[cfg(test)]',
    '#[allow(dead_code)]',
    'fn helper() {',
    '    let _a = "}";',
    '    let _b = r#"not a closing brace }"#;',
    '    let _c = \'}\';',
    '    let _d = b\'{\';',
    '    /* nested /* comment } */ still comment } */',
    '}',
    '',
    '#[cfg(test)]',
    'const FIXTURE: Sample = Sample { count: 1 };',
    '',
    'pub fn after_one() {}',
    'pub fn after_two() {}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    fn works() {}',
    '}',
    '',
  ].join('\n');

  // Kept lines: line 1 (before), blank 2, blank 5, blank 15, blank 18, after_one, after_two => 7
  assert.equal(countRustProdLines(src), 7);
});

test('lintFileSizeRatchet enforces per-scope monorepo caps, shrink-only baselines, and test exclusions', () => {
  const dir = makeTempDir();
  try {
    // apps/web/src cap = 400
    writeFile(dir, 'apps/web/src/BigView.tsx', 'export const x = 1;\n'.repeat(405));
    writeFile(dir, 'apps/web/src/LegacyView.tsx', 'export const x = 1;\n'.repeat(420));
    writeFile(dir, 'apps/web/src/BigView.test.tsx', 'export const t = 1;\n'.repeat(500));
    // apps/ios/Sources cap = 800
    writeFile(dir, 'apps/ios/Sources/Big.swift', 'let x = 1\n'.repeat(805));
    // site/src cap = 600
    writeFile(dir, 'site/src/Big.tsx', 'export const s = 1;\n'.repeat(605));
    // tools cap = 900 (tests excluded)
    writeFile(dir, 'tools/big-script.mjs', 'const a = 1;\n'.repeat(905));
    writeFile(dir, 'tools/big-script-test.mjs', 'const a = 1;\n'.repeat(1200));
    // apps/NSH Rust cap = 900 (crates + edge/crates)
    writeFile(dir, 'apps/NSH/edge/crates/edge-core/src/huge.rs', 'pub fn f() {}\n'.repeat(905));
    // gitignored generated NSH SDK typings under apps/NSH/src/.nsh/ must be excluded
    writeFile(dir, 'apps/NSH/src/.nsh/types/nsh/base.d.ts', 'export type X = string;\n'.repeat(1500));

    const findings = lintFileSizeRatchet({
      rootDir: dir,
      baselines: {
        'apps/web/src/LegacyView.tsx': 420,
      },
    });

    const files = findings.map((f) => f.file).sort();
    assert.deepEqual(files, [
      'apps/NSH/edge/crates/edge-core/src/huge.rs',
      'apps/ios/Sources/Big.swift',
      'apps/web/src/BigView.tsx',
      'site/src/Big.tsx',
      'tools/big-script.mjs',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every scope in MONOREPO_SCOPES discovers > 0 files on the real repository', () => {
  for (const scope of MONOREPO_SCOPES) {
    const discovered = collectScopeFiles(REPO_ROOT, scope);
    assert.ok(
      discovered.length > 0,
      `MONOREPO_SCOPES entry "${scope.id}" discovered 0 files on REPO_ROOT — check its root path(s)`,
    );
  }
});

test('lintFileSizeRatchet passes on all non-T25 files in the real repository', () => {
  const findings = lintFileSizeRatchet({ rootDir: REPO_ROOT });
  const t25TargetRe =
    /^server\/crates\/(?:fdbase-mod-(?:chat|tables|kb)\/src\/service\.rs|fdbase-core\/src\/gateway(?:\.rs|\/.*))$/;
  const unexpected = findings.filter((f) => !t25TargetRe.test(f.file));
  assert.deepEqual(unexpected, []);
});
