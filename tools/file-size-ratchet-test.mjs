import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_PROD_LINES,
  LEGACY_BASELINES,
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

test('lintFileSizeRatchet passes on all non-T25 files in the real repository', () => {
  const findings = lintFileSizeRatchet({ rootDir: REPO_ROOT });
  const t25TargetRe =
    /^server\/crates\/(?:fdbase-mod-(?:chat|tables|kb)\/src\/service\.rs|fdbase-core\/src\/gateway(?:\.rs|\/.*))$/;
  const unexpected = findings.filter((f) => !t25TargetRe.test(f.file));
  assert.deepEqual(unexpected, []);
});
