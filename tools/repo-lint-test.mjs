import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  checkActionsPinSha,
  checkAllowNeedsReason,
  checkBrokenMdLinks,
  checkDecisionsLogIntegrity,
  checkDiffSize,
  checkDisableNeedsReason,
  checkDocBudget,
  checkNoArchiveBacklink,
  checkNoAwsLcRsDep,
  checkNoBidiUnicode,
  checkNoCopyleftCalendarCrates,
  checkNoCrossModDep,
  checkNoEmptyCatch,
  checkNoFixedSleep,
  checkNoLocatorScreenshot,
  checkNoNativeDialogs,
  checkNoRawHex,
  checkNoRepoScreenshots,
  checkNoSqliteDep,
  checkNoTodoMarker,
  checkNoTransitionAll,
  checkNshNoEmojiInUi,
  checkNshNoPopoverTriggerOnPress,
  checkOpenApiSync,
  checkPluginSdkSchemaSsot,
  checkSecretFile,
  checkSseShapeContract,
  checkWhatsNewBudget,
  lintRepo,
} from './repo-lint.mjs';
import { checkLocalePacksParity, syncLocalePacks } from './sync-locale-packs.mjs';

function makeTempDir(prefix = 'fdbase-lint-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('no-raw-hex rejects hex colors outside apps/web/src/styles/theme.css and skips sub-apps', () => {
  const badCss = checkNoRawHex('apps/web/src/views/chat.css', '.bubble { color: #ff00aa; }');
  assert.equal(badCss.length, 1);
  assert.equal(badCss[0].rule, 'no-raw-hex');
  assert.match(badCss[0].message, /theme\.css/);

  const badTsx = checkNoRawHex('apps/web/src/views/Chat.tsx', 'const c = "#123";');
  assert.equal(badTsx.length, 1);

  const okTheme = checkNoRawHex('apps/web/src/styles/theme.css', ':root { --bg: #ffffff; }');
  assert.equal(okTheme.length, 0);

  const okVar = checkNoRawHex('apps/web/src/views/chat.css', '.bubble { color: var(--text); }');
  assert.equal(okVar.length, 0);

  const okUrlFrag = checkNoRawHex('apps/web/src/views/chat.css', '.icon { filter: url(#abc); }');
  assert.equal(okUrlFrag.length, 0);

  // Other apps and site have their own constitution checks
  assert.equal(checkNoRawHex('apps/NSH/src/App.css', '.x { color: #123456; }').length, 0);
  assert.equal(checkNoRawHex('site/src/App.css', '.x { color: #123456; }').length, 0);
});

test('no-transition-all rejects transition: all in apps/web and allows explicit properties', () => {
  const bad1 = checkNoTransitionAll('apps/web/src/shell/nav.css', '.btn { transition: all 0.2s ease; }');
  assert.equal(bad1.length, 1);
  assert.equal(bad1[0].rule, 'no-transition-all');
  assert.match(bad1[0].message, /explicit animatable properties/i);

  const bad2 = checkNoTransitionAll('apps/web/src/shell/nav.css', '.btn { transition-property: all; }');
  assert.equal(bad2.length, 1);

  const ok = checkNoTransitionAll(
    'apps/web/src/shell/nav.css',
    '.btn { transition: background-color var(--hover), color var(--hover); }',
  );
  assert.equal(ok.length, 0);

  assert.equal(checkNoTransitionAll('site/src/index.css', '.x { transition: all 0.2s; }').length, 0);
});

test('no-native-dialogs rejects window.alert/confirm/prompt in apps/web and allows Base UI dialogs', () => {
  assert.equal(checkNoNativeDialogs('apps/web/src/App.tsx', 'window.alert("hi");').length, 1);
  assert.equal(checkNoNativeDialogs('apps/web/src/App.tsx', 'window.confirm("ok?");').length, 1);
  assert.equal(checkNoNativeDialogs('apps/web/src/App.tsx', 'window.prompt("name");').length, 1);

  const ok = checkNoNativeDialogs('apps/web/src/App.tsx', 'openConfirmDialog({ title: "Delete" });');
  assert.equal(ok.length, 0);

  assert.equal(checkNoNativeDialogs('site/src/App.tsx', 'window.alert("hi");').length, 0);
});

test('no-cross-mod-dep rejects cross fdbase-mod-* dependencies and allows core/proto', () => {
  const badToml = `
[package]
name = "fdbase-mod-chat"
version = "0.1.0"

[dependencies]
fdbase-proto = { workspace = true }
fdbase-mod-kb = { workspace = true }
`;
  const hits = checkNoCrossModDep('server/crates/fdbase-mod-chat/Cargo.toml', badToml);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'no-cross-mod-dep');
  assert.match(hits[0].message, /fdbase-mod-kb/);

  const okToml = `
[package]
name = "fdbase-mod-chat"
version = "0.1.0"

[dependencies]
fdbase-proto = { workspace = true }
fdbase-core = { workspace = true }
`;
  assert.equal(checkNoCrossModDep('server/crates/fdbase-mod-chat/Cargo.toml', okToml).length, 0);
});

test('allow-needs-reason enforces reason comments on non-test #[allow(...)]', () => {
  const bad = checkAllowNeedsReason(
    'server/crates/fdbase-core/src/lib.rs',
    '#[allow(clippy::unwrap_used)]\npub fn bad() {}',
  );
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'allow-needs-reason');
  assert.match(bad[0].message, /\/\/ reason:/);

  const okSameLine = checkAllowNeedsReason(
    'server/crates/fdbase-core/src/lib.rs',
    '#[allow(dead_code)] // reason: reserved for Wire v2\npub fn ok() {}',
  );
  assert.equal(okSameLine.length, 0);

  const okPrevLine = checkAllowNeedsReason(
    'server/crates/fdbase-core/src/lib.rs',
    '// -- compatibility shim until v0.2\n#[allow(deprecated)]\npub fn ok() {}',
  );
  assert.equal(okPrevLine.length, 0);

  const okTestMod = checkAllowNeedsReason(
    'server/crates/fdbase-core/src/lib.rs',
    '#[cfg(test)]\nmod tests {\n  #[allow(clippy::unwrap_used)]\n  fn t() {}\n}',
  );
  assert.equal(okTestMod.length, 0);

  const okToSchema = checkAllowNeedsReason(
    'server/crates/fdbase-server/src/routes/kb.rs',
    '#[derive(Debug, ToSchema)]\n#[allow(dead_code)]\npub struct Upload {}',
  );
  assert.equal(okToSchema.length, 0);

  // Vendored upstream ZeroClaw files are isolated per ADR-0007 §2,
  // while FDBase's src/bridge/ & src/lib.rs remain strictly enforced.
  const okVendoredUpstream = checkAllowNeedsReason(
    'server/crates/fdbase-agent-zeroclaw/src/upstream/agent.rs',
    '#![allow(clippy::unwrap_used)]\npub fn run() {}',
  );
  assert.equal(okVendoredUpstream.length, 0);

  const badBridge = checkAllowNeedsReason(
    'server/crates/fdbase-agent-zeroclaw/src/bridge/model.rs',
    '#[allow(dead_code)]\npub fn bad() {}',
  );
  assert.equal(badBridge.length, 1);
  assert.equal(badBridge[0].rule, 'allow-needs-reason');
});

test('no-sqlite-dep blocks rusqlite, libsqlite3-sys, and sqlx sqlite features in Cargo.toml & Cargo.lock', () => {
  const badDirectToml = `
[package]
name = "fdbase-agent-zeroclaw"
version = "0.1.0"

[dependencies]
rusqlite = { version = "0.32", features = ["bundled"] }
libsqlite3-sys = "0.30"
aliased = { package = "rusqlite", version = "0.32" }
`;
  const directHits = checkNoSqliteDep('server/crates/fdbase-agent-zeroclaw/Cargo.toml', badDirectToml);
  assert.equal(directHits.length, 3);
  for (const h of directHits) {
    assert.equal(h.rule, 'no-sqlite-dep');
    assert.match(h.message, /ADR-0007|0007-builtin-zeroclaw-default-agent/i);
    assert.match(h.message, /Fix:/);
  }

  const badSqlxMultilineToml = `
[workspace.dependencies]
sqlx = { version = "0.8", default-features = false, features = [
    "postgres",
    "sqlite",
    "runtime-tokio",
] }

[dependencies.sqlx]
version = "0.8"
features = ["sqlite-unbundled"]

[features]
bad = ["sqlx/sqlite"]
`;
  const sqlxHits = checkNoSqliteDep('server/Cargo.toml', badSqlxMultilineToml);
  assert.equal(sqlxHits.length, 3);
  assert.ok(sqlxHits.every((h) => h.rule === 'no-sqlite-dep'));

  const okPgToml = `
[workspace.dependencies]
sqlx = { version = "0.8", default-features = false, features = [
    "postgres",
    "runtime-tokio",
    "tls-rustls",
] }
# rusqlite = "0.32" (commented out)
`;
  assert.equal(checkNoSqliteDep('server/Cargo.toml', okPgToml).length, 0);

  // docs/archive and target paths are excluded
  assert.equal(checkNoSqliteDep('docs/archive/old/Cargo.toml', badDirectToml).length, 0);
  assert.equal(checkNoSqliteDep('server/target/debug/Cargo.toml', badDirectToml).length, 0);

  // Cargo.lock: rusqlite or non-inert libsqlite3-sys MUST fail
  const badLockRusqlite = `
[[package]]
name = "zeroclaw"
version = "0.1.0"
dependencies = [
 "rusqlite",
]

[[package]]
name = "rusqlite"
version = "0.32.0"
dependencies = [
 "libsqlite3-sys",
]

[[package]]
name = "libsqlite3-sys"
version = "0.30.1"
`;
  const badLockHits = checkNoSqliteDep('server/Cargo.lock', badLockRusqlite);
  assert.equal(badLockHits.length, 2);
  assert.ok(badLockHits.every((h) => h.rule === 'no-sqlite-dep'));

  // Cargo.lock: orphan libsqlite3-sys without sqlx optional chain MUST fail
  const orphanLock = `
[[package]]
name = "libsqlite3-sys"
version = "0.30.1"
`;
  assert.equal(checkNoSqliteDep('apps/NSH/Cargo.lock', orphanLock).length, 1);

  // Cargo.lock: inert Cargo optional-dep resolution of sqlx-sqlite under sqlx/sqlx-macros-core passes
  const inertSqlxLock = `
[[package]]
name = "sqlx"
version = "0.8.6"
dependencies = [
 "sqlx-postgres",
 "sqlx-sqlite",
]

[[package]]
name = "sqlx-macros-core"
version = "0.8.6"
dependencies = [
 "sqlx-sqlite",
]

[[package]]
name = "sqlx-sqlite"
version = "0.8.6"
dependencies = [
 "libsqlite3-sys",
]

[[package]]
name = "libsqlite3-sys"
version = "0.30.1"
`;
  assert.equal(checkNoSqliteDep('server/Cargo.lock', inertSqlxLock).length, 0);
});

test('no-bidi-unicode rejects invisible bidi control characters', () => {
  const bad = checkNoBidiUnicode('server/crates/fdbase-core/src/lib.rs', 'let x = "\u202Eadmin";');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'no-bidi-unicode');
  assert.match(bad[0].message, /U\+202E/);

  const ok = checkNoBidiUnicode('server/crates/fdbase-core/src/lib.rs', 'let x = "normal text 中文";');
  assert.equal(ok.length, 0);
});

test('no-secret-files rejects secrets and allows .env.example and plugins/registry/public.key', () => {
  assert.equal(checkSecretFile('.env')?.rule, 'no-secret-files');
  assert.equal(checkSecretFile('.env.local')?.rule, 'no-secret-files');
  assert.equal(checkSecretFile('deploy/.master.key')?.rule, 'no-secret-files');
  assert.equal(checkSecretFile('certs/server.pem')?.rule, 'no-secret-files');
  assert.equal(checkSecretFile('keys/ed25519.key')?.rule, 'no-secret-files');
  assert.equal(checkSecretFile('release.secret')?.rule, 'no-secret-files');

  assert.equal(checkSecretFile('.env.example'), null);
  assert.equal(checkSecretFile('plugins/registry/public.key'), null);
  assert.equal(checkSecretFile('server/crates/fdbase-core/src/lib.rs'), null);
});

test('no-todo-marker rejects TODO/FIXME in prod files and ignores tests', () => {
  const bad = checkNoTodoMarker('server/crates/fdbase-core/src/lib.rs', '// TODO: finish this');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'no-todo-marker');

  const okTestFile = checkNoTodoMarker('server/crates/fdbase-core/tests/auth_test.rs', '// TODO: ok in test');
  assert.equal(okTestFile.length, 0);

  const okCfgTest = checkNoTodoMarker(
    'server/crates/fdbase-core/src/lib.rs',
    'pub fn ok() {}\n#[cfg(test)]\nmod tests {\n  // FIXME: test helper\n}',
  );
  assert.equal(okCfgTest.length, 0);

  // Vendored upstream ZeroClaw files are exempt, while src/bridge/ is strictly checked
  assert.equal(
    checkNoTodoMarker(
      'server/crates/fdbase-agent-zeroclaw/src/upstream/loop_.rs',
      '// TODO: upstream comment',
    ).length,
    0,
  );
  assert.equal(
    checkNoTodoMarker(
      'server/crates/fdbase-agent-zeroclaw/src/bridge/memory.rs',
      '// TODO: must not ship',
    ).length,
    1,
  );
});

test('doc-budget enforces line caps and YAML frontmatter description', () => {
  const validHeader = '---\ndescription: Read when working on core.\n---\n\n';
  assert.equal(checkDocBudget('AGENTS.md', `${validHeader}# OK\n`).length, 0);
  assert.equal(checkDocBudget('REVIEW.md', `${validHeader}# OK\n`).length, 0);
  assert.equal(checkDocBudget('ROADMAP.md', `${validHeader}# OK\n`).length, 0);
  assert.equal(checkDocBudget('docs/design/guide.md', `${validHeader}# OK\n`).length, 0);

  // Missing frontmatter fails
  const noFm = checkDocBudget('docs/design/guide.md', '# No frontmatter\n');
  assert.equal(noFm.length, 1);
  assert.equal(noFm[0].rule, 'doc-budget');
  assert.match(noFm[0].message, /description:/);

  // Exceeding line budget fails
  const overAgents = `${validHeader}${'line\n'.repeat(80)}`;
  const hitsAgents = checkDocBudget('AGENTS.md', overAgents);
  assert.equal(hitsAgents.length, 1);
  assert.match(hitsAgents[0].message, /<= 80/);

  const overReview = `${validHeader}${'line\n'.repeat(60)}`;
  const hitsReview = checkDocBudget('REVIEW.md', overReview);
  assert.equal(hitsReview.length, 1);
  assert.match(hitsReview[0].message, /<= 60/);

  const overDoc = `${validHeader}${'line\n'.repeat(500)}`;
  const hitsDoc = checkDocBudget('docs/architecture.md', overDoc);
  assert.equal(hitsDoc.length, 1);
  assert.match(hitsDoc[0].message, /<= 500/);

  // Non-governed markdown files are ignored
  assert.equal(checkDocBudget('README.md', '# Plain readme\n').length, 0);

  // Cold archive files (except docs/archive/README.md) are exempt from doc-budget
  assert.equal(checkDocBudget('docs/archive/PROJECT_TODO.md', 'line\n'.repeat(800)).length, 0);
  assert.equal(checkDocBudget('docs/archive/README.md', '# Missing frontmatter\n').length, 1);
  assert.equal(checkDocBudget('docs/archive/README.md', `${validHeader}# Archive\n`).length, 0);

  // docs/STATUS.md has an 80-line budget
  assert.equal(checkDocBudget('docs/STATUS.md', `${validHeader}${'line\n'.repeat(80)}`).length, 1);
});

test('broken-md-link catches missing relative links and ignores external, anchors, code, and archive', () => {
  const dir = makeTempDir();
  try {
    writeFile(dir, 'docs/README.md', '# Docs\n');
    writeFile(dir, 'ROADMAP.md', '# Roadmap\n');

    const okMd = [
      '[Docs](docs/README.md#section)',
      '[External](https://example.com/missing)',
      '[Anchor](#local-heading)',
      '`[InlineCode](does/not/exist.md)`',
      '```md',
      '[Fenced](also/missing.md)',
      '```',
    ].join('\n');
    assert.equal(checkBrokenMdLinks('README.md', okMd, dir).length, 0);

    const badMd = '[Broken](docs/missing-file.md)\n[AlsoBroken](../nope.md#frag)\n';
    const hits = checkBrokenMdLinks('docs/guide.md', badMd, dir);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].rule, 'broken-md-link');
    assert.equal(hits[0].line, 1);
    assert.match(hits[0].message, /missing-file\.md/);

    // Cold archive is skipped
    assert.equal(checkBrokenMdLinks('docs/archive/OLD.md', badMd, dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no-archive-backlink blocks active entry docs from linking docs/archive/ while allowing docs/README.md', () => {
  const badRoot = checkNoArchiveBacklink('AGENTS.md', 'See [Old](docs/archive/PROJECT_TODO.md).\n');
  assert.equal(badRoot.length, 1);
  assert.equal(badRoot[0].rule, 'no-archive-backlink');
  assert.equal(badRoot[0].line, 1);

  const badStatus = checkNoArchiveBacklink('docs/STATUS.md', 'See [Archive](archive/CUTOVER_CHECKLIST.md).\n');
  assert.equal(badStatus.length, 1);
  assert.equal(badStatus[0].rule, 'no-archive-backlink');

  // Inline code mention (not a Markdown link) is allowed
  assert.equal(checkNoArchiveBacklink('docs/STATUS.md', 'Archived in `docs/archive/`.\n').length, 0);

  // docs/README.md is allowed to index archive/README.md
  assert.equal(checkNoArchiveBacklink('docs/README.md', 'See [Archive](archive/README.md).\n').length, 0);
});

test('decisions-log-integrity verifies consecutive decision IDs starting from #1', () => {
  const okLog = [
    '---',
    'description: Decisions log.',
    '---',
    '| # | 日期 | 决定 | 原因 |',
    '| :--- | :--- | :--- | :--- |',
    '| #1 | 2026-12-31 | A | r1 |',
    '| #2 | 2026-12-31 | B | r2 |',
    '| #3 | 2026-12-31 | C | r3 |',
  ].join('\n');
  assert.equal(checkDecisionsLogIntegrity('docs/DECISIONS.md', okLog).length, 0);

  // Skipped ID (#1 -> #3)
  const skipped = okLog.replace('| #2 |', '| #3 |').replace('| #3 | 2026-12-31 | C', '| #4 | 2026-12-31 | C');
  const skipHits = checkDecisionsLogIntegrity('docs/DECISIONS.md', skipped);
  assert.ok(skipHits.length >= 1);
  assert.equal(skipHits[0].rule, 'decisions-log-integrity');
  assert.match(skipHits[0].message, /expected "#2"/);

  // Duplicate ID (#1 -> #1)
  const dup = okLog.replace('| #2 |', '| #1 |');
  const dupHits = checkDecisionsLogIntegrity('docs/DECISIONS.md', dup);
  assert.equal(dupHits.length, 1);
  assert.equal(dupHits[0].rule, 'decisions-log-integrity');

  // Out-of-order ID (#2 -> #1)
  const reversed = okLog
    .replace('| #1 | 2026-12-31 | A', '| #2 | 2026-12-31 | A')
    .replace('| #2 | 2026-12-31 | B', '| #1 | 2026-12-31 | B');
  const revHits = checkDecisionsLogIntegrity('docs/DECISIONS.md', reversed);
  assert.ok(revHits.length >= 1);

  // Empty / missing table fails
  assert.equal(checkDecisionsLogIntegrity('docs/DECISIONS.md', '# Empty\n').length, 1);

  // Other files are ignored
  assert.equal(checkDecisionsLogIntegrity('docs/README.md', '# Not decisions\n').length, 0);
});

test('openapi-sync-reminder fails when server routes are staged without docs/openapi.json', () => {
  const missing = checkOpenApiSync(['server/crates/fdbase-server/src/routes/kb.rs']);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].rule, 'openapi-sync-reminder');
  assert.match(missing[0].message, /make openapi/);

  const synced = checkOpenApiSync([
    'server/crates/fdbase-server/src/routes/kb.rs',
    'docs/openapi.json',
  ]);
  assert.equal(synced.length, 0);

  const unrelated = checkOpenApiSync(['server/crates/fdbase-core/src/lib.rs']);
  assert.equal(unrelated.length, 0);
});

test('diff-size warns above warnLines, fails above maxLines, and excludes docs/tests/generated', () => {
  const dir = makeTempDir();
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });

    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', 'pub fn init() {}\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });

    // Large doc + test (including -test.py / -test.mjs / .spec.tsx) + generated changes should NOT trigger diff-size
    writeFile(dir, 'docs/notes.md', 'doc\n'.repeat(2000));
    writeFile(dir, 'server/crates/fdbase-core/tests/big_test.rs', '// test\n'.repeat(2000));
    writeFile(dir, 'tools/foo-test.py', '# test\n'.repeat(2000));
    writeFile(dir, 'tools/bar-test.mjs', '// test\n'.repeat(2000));
    writeFile(dir, 'apps/web/src/app.spec.tsx', '// test\n'.repeat(2000));
    writeFile(dir, 'docs/openapi.json', '{}\n'.repeat(2000));
    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', 'pub fn init() {}\n// small\n'.repeat(5));

    const okWarnings = [];
    const okHits = checkDiffSize({
      rootDir: dir,
      diffBase: 'HEAD',
      warnLines: 30,
      maxLines: 50,
      onWarn: (msg) => okWarnings.push(msg),
    });
    assert.equal(okHits.length, 0);
    assert.equal(okWarnings.length, 0);

    // Between warnLines and maxLines: prints WARN but does not block
    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', 'pub fn w() {}\n'.repeat(40));
    const midWarnings = [];
    const midHits = checkDiffSize({
      rootDir: dir,
      diffBase: 'HEAD',
      warnLines: 30,
      maxLines: 50,
      onWarn: (msg) => midWarnings.push(msg),
    });
    assert.equal(midHits.length, 0);
    assert.equal(midWarnings.length, 1);
    assert.match(midWarnings[0], /WARN/);

    // Exceeding maxLines SHOULD trigger diff-size error
    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', 'pub fn a() {}\n'.repeat(60));
    const badHits = checkDiffSize({ rootDir: dir, diffBase: 'HEAD', warnLines: 30, maxLines: 50 });
    assert.equal(badHits.length, 1);
    assert.equal(badHits[0].rule, 'diff-size');
    assert.match(badHits[0].message, /<= 50/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no-repo-screenshots blocks stray screenshots and allows whitelisted asset directories', () => {
  for (const bad of ['screenshot.png', 'docs/capture.jpg', 'apps/web/src/debug.jpeg', 'tmp/view.webp']) {
    const hit = checkNoRepoScreenshots(bad);
    assert.ok(hit, `expected blocked: ${bad}`);
    assert.equal(hit.rule, 'no-repo-screenshots');
    assert.match(hit.message, /artifact\/tmp/i);
  }

  for (const ok of [
    'brand/fdbase-icon-dark-1024.png',
    'apps/web/public/logo.png',
    'docs/design/assets/flow.webp',
    'docs/design/reference/desktop-dark.png',
    'apps/web/e2e/__snapshots__/home.png',
    'site/public/screenshots/hub-ai-light.webp',
    'apps/ios/App/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-Light.png',
    'apps/NSH/assets/icon.png',
    'assets/banner.jpg',
    'server/crates/fdbase-core/src/lib.rs',
  ]) {
    assert.equal(checkNoRepoScreenshots(ok), null, `expected allowed: ${ok}`);
  }
});

test('actions-pin-sha enforces 40-char lowercase SHA on external workflow actions', () => {
  const badWorkflow = `
name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@master
      - uses: pnpm/action-setup@1234567
      - uses: actions/cache@ABCDEF0123456789ABCDEF0123456789ABCDEF01
`;
  const hits = checkActionsPinSha('.github/workflows/ci.yml', badWorkflow);
  assert.equal(hits.length, 4);
  for (const h of hits) {
    assert.equal(h.rule, 'actions-pin-sha');
    assert.match(h.message, /40-character lowercase/i);
  }

  const okWorkflow = `
name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4
      - uses: ./.github/actions/setup-rust
      - uses: docker://alpine:3.20
      # - uses: actions/checkout@v4
`;
  assert.equal(checkActionsPinSha('.github/workflows/ci.yaml', okWorkflow).length, 0);
  assert.equal(checkActionsPinSha('docs/example.yml', badWorkflow).length, 0);
});

test('lintRepo supports --staged mode on a real git repository', () => {
  const dir = makeTempDir();
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });

    writeFile(dir, 'apps/web/src/styles/theme.css', ':root { --text: #1a1c1f; }\n');
    writeFile(dir, 'apps/web/src/views/bad.css', '.x { color: #123456; transition: all 0.2s; }\n');
    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', '// TODO: remove me\npub fn f() {}\n');
    writeFile(dir, 'server/crates/fdbase-server/src/routes/chat.rs', 'pub fn route() {}\n');
    execFileSync('git', ['add', '.'], { cwd: dir });

    const stagedFindings = lintRepo({ rootDir: dir, staged: true });
    const rules = new Set(stagedFindings.map((f) => f.rule));
    assert.ok(rules.has('no-raw-hex'));
    assert.ok(rules.has('no-transition-all'));
    assert.ok(rules.has('no-todo-marker'));
    assert.ok(rules.has('openapi-sync-reminder'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRepo full-repo mode scans untracked files in git repositories', () => {
  const dir = makeTempDir();
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });

    writeFile(dir, 'server/crates/fdbase-core/src/lib.rs', 'pub fn ok() {}\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });

    // Create untracked files without `git add`
    writeFile(dir, 'untracked-shot.png', 'fake-png');
    writeFile(
      dir,
      '.github/workflows/unpinned.yml',
      'name: Test\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n',
    );

    const findings = lintRepo({ rootDir: dir, staged: false });
    const rules = new Set(findings.map((f) => f.rule));
    assert.ok(rules.has('no-repo-screenshots'), `expected no-repo-screenshots, got: ${[...rules]}`);
    assert.ok(rules.has('actions-pin-sha'), `expected actions-pin-sha, got: ${[...rules]}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRepo full-repo mode catches cross-module SQL and bare DROP COLUMN migrations', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'server/crates/fdbase-mod-tables/src/repo.rs',
      'pub fn leak() {\n    let _ = "SELECT * FROM kb_documents WHERE id = $1";\n}\n',
    );
    writeFile(
      dir,
      'server/migrations/0012_drop_col.sql',
      'ALTER TABLE data_tables DROP COLUMN obsolete_col;\n',
    );

    const findings = lintRepo({ rootDir: dir, staged: false });
    const sqlHit = findings.find((f) => f.rule === 'sql-ownership-cross-module');
    const migrateHit = findings.find((f) => f.rule === 'migrate-no-destructive');

    assert.ok(sqlHit, `expected sql-ownership-cross-module finding, got: ${JSON.stringify(findings)}`);
    assert.equal(sqlHit.file, 'server/crates/fdbase-mod-tables/src/repo.rs');
    assert.equal(sqlHit.line, 2);

    assert.ok(migrateHit, `expected migrate-no-destructive finding, got: ${JSON.stringify(findings)}`);
    assert.equal(migrateHit.file, 'server/migrations/0012_drop_col.sql');
    assert.equal(migrateHit.line, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRepo full-repo mode enforces ADR-0002 / DECISIONS #21 official-plugin-boundary', () => {
  const dir = makeTempDir();
  try {
    writeFile(dir, 'plugins/plugins/custom-sidecar/Cargo.toml', '[package]\nname = "custom-sidecar"\n');
    writeFile(dir, 'plugins/plugins/channel-feishu/Cargo.toml', '[package]\nname = "channel-feishu"\n');

    const findings = lintRepo({ rootDir: dir, staged: false });
    const hits = findings.filter((f) => f.rule === 'official-plugin-boundary');
    assert.equal(hits.length, 2, `expected 2 official-plugin-boundary findings, got: ${JSON.stringify(findings)}`);
    const files = hits.map((h) => h.file).sort();
    assert.deepEqual(files, ['plugins/plugins/channel-feishu', 'plugins/plugins/custom-sidecar']);
    assert.match(hits[0].message, /DECISIONS\.md #21/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('disable-reason requires -- reason on eslint/stylelint/ts-expect-error directives', () => {
  const bad = checkDisableNeedsReason(
    'apps/web/src/views/Demo.tsx',
    '// eslint-disable-next-line react-hooks/exhaustive-deps\n// @ts-expect-error\n',
  );
  assert.equal(bad.length, 2);
  assert.ok(bad.every((f) => f.rule === 'disable-reason'));

  const ok = checkDisableNeedsReason(
    'apps/web/src/views/Demo.tsx',
    '// eslint-disable-next-line react-hooks/exhaustive-deps -- ref is stable\n// @ts-expect-error -- legacy bridge\n',
  );
  assert.equal(ok.length, 0);
});

test('no-empty-catch rejects silent empty catch blocks and allows commented/handled catches', () => {
  const bad = checkNoEmptyCatch('apps/web/src/lib/util.ts', 'try { run(); } catch (e) {}');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'no-empty-catch');

  const okComment = checkNoEmptyCatch('apps/web/src/lib/util.ts', 'try { run(); } catch { /* intentional */ }');
  assert.equal(okComment.length, 0);
});

test('fixed-sleep blocks waitForTimeout and setTimeout promises in e2e tests', () => {
  const bad = checkNoFixedSleep(
    'apps/web/e2e/new-flow.spec.ts',
    'await page.waitForTimeout(500);\nawait new Promise((r) => setTimeout(r, 100));\n',
  );
  assert.equal(bad.length, 2);
  assert.ok(bad.every((f) => f.rule === 'fixed-sleep'));

  const ok = checkNoFixedSleep('apps/web/e2e/new-flow.spec.ts', 'await expect(btn).toBeVisible();\n');
  assert.equal(ok.length, 0);
});

test('no-locator-screenshot blocks locator.screenshot and clip screenshots', () => {
  const bad = checkNoLocatorScreenshot(
    'apps/web/e2e/visual.spec.ts',
    'await page.locator(".card").screenshot();\nawait page.screenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } });\n',
  );
  assert.equal(bad.length, 2);
  assert.ok(bad.every((f) => f.rule === 'no-locator-screenshot'));

  const ok = checkNoLocatorScreenshot('apps/web/e2e/visual.spec.ts', 'await page.screenshot({ fullPage: true });\n');
  assert.equal(ok.length, 0);
});

test('sse-shape-contract rejects deleting fields without bumping min_client_version', () => {
  const prev = {
    min_client_version: '0.9.0',
    events: { heartbeat: { rev: 'number', timestamp: 'string', type: 'string' } },
  };
  const breakingNoBump = {
    min_client_version: '0.9.0',
    events: { heartbeat: { rev: 'number', type: 'string' } },
  };
  const rejected = checkSseShapeContract(prev, breakingNoBump);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'sse-shape-contract');
  assert.match(rejected[0].message, /min_client_version/);

  const breakingWithBump = {
    min_client_version: '1.0.0',
    events: { heartbeat: { rev: 'number', type: 'string' } },
  };
  assert.equal(checkSseShapeContract(prev, breakingWithBump).length, 0);
});

test('whats-new-budget enforces single latest entry and <= 300 KiB payload size', () => {
  const ok = checkWhatsNewBudget(
    'apps/web/src/shell/announcements.json',
    JSON.stringify({ announcements: [{ version: 'v1.0.0', title: 'Release', highlights: ['ok'] }] }),
  );
  assert.equal(ok.length, 0);

  const tooMany = checkWhatsNewBudget(
    'apps/web/src/shell/announcements.json',
    JSON.stringify({ announcements: [{ version: 'v1.0.1' }, { version: 'v1.0.0' }] }),
  );
  assert.equal(tooMany.length, 1);
  assert.equal(tooMany[0].rule, 'whats-new-budget');

  const tooBig = checkWhatsNewBudget(
    'apps/web/src/shell/announcements.json',
    JSON.stringify({ announcements: [{ version: 'v1.0.0', body: 'x'.repeat(301 * 1024) }] }),
  );
  assert.equal(tooBig.length, 1);
  assert.equal(tooBig[0].rule, 'whats-new-budget');
});

test('nsh-no-popover-trigger-onpress catches Double-Toggle deadlocks with accurate line numbers and handles multiline JSX', () => {
  const badUpdate = [
    'export function Header() {',
    '  return (',
    '    <Popover',
    '      open={createMenuOpen()}',
    '      placement="bottom"',
    '      onOpenChange={({ open }) => createMenuOpen.set(open)}',
    '      trigger={',
    '        <Button',
    '          testID="workspace-create-menu-btn"',
    '          tooltip={<ToneTooltip label={`New ${kind()}`} shortcut="⌘N" />}',
    '          style={{ padding: 4 }}',
    '          onPress={() => createMenuOpen.update((v) => !v)}',
    '        >',
    '          <ToneIcon name="plus" size={15} />',
    '        </Button>',
    '      }',
    '    >',
    '      <Button onPress={() => handleCreatePage()}>New Page</Button>',
    '    </Popover>',
    '  );',
    '}',
  ].join('\n');

  const hits = checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/WorkspaceView.tsx', badUpdate);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'nsh-no-popover-trigger-onpress');
  assert.equal(hits[0].file, 'apps/NSH/src/views/WorkspaceView.tsx');
  assert.equal(hits[0].line, 12);
  assert.match(hits[0].message, /Double-Toggle/i);
  assert.match(hits[0].message, /onOpenChange/);

  // Catches .set(!open()), reversed attribute order (trigger before onOpenChange), and JSX apostrophes
  const badReversed = [
    '<Popover',
    '  trigger={',
    '    <Button',
    '      onPress={() => menuOpen.set(!menuOpen())}',
    '    >',
    "      <Text>Don't toggle twice</Text>",
    '    </Button>',
    '  }',
    '  onOpenChange={(e) => menuOpen.set(e.open)}',
    '/>',
  ].join('\n');
  const revHits = checkNshNoPopoverTriggerOnPress(
    'apps/NSH/src/views/home/WidgetCardShell.tsx',
    badReversed,
  );
  assert.equal(revHits.length, 1);
  assert.equal(revHits[0].line, 4);

  // Clean Popover: no onPress on trigger, even when children buttons have onPress
  const cleanPopover = [
    '<Popover',
    '  open={menuOpen()}',
    '  onOpenChange={({ open }) => menuOpen.set(open)}',
    '  trigger={',
    '    <Button',
    '      testID="menu-btn"',
    '      accessibilityLabel="onPress=not-an-attribute"',
    '      // onPress={() => menuOpen.set(true)}',
    '      style={MOTION.press}',
    '    >',
    "      <Text>User's menu</Text>",
    '    </Button>',
    '  }',
    '>',
    '  <Button onPress={() => doAction()}>Action</Button>',
    '</Popover>',
  ].join('\n');
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/shell/Sidebar.tsx', cleanPopover).length,
    0,
  );

  // Pass-through trigger and Popover without onOpenChange pass
  assert.equal(
    checkNshNoPopoverTriggerOnPress(
      'apps/NSH/src/views/workspace/chrome/IconPickerPopover.tsx',
      '<Popover open={props.open} onOpenChange={({ open }) => props.onOpenChange(open)} trigger={props.trigger} />',
    ).length,
    0,
  );
  assert.equal(
    checkNshNoPopoverTriggerOnPress(
      'apps/NSH/src/views/Foo.tsx',
      '<Popover trigger={<Button onPress={() => doSomething()} />} />',
    ).length,
    0,
  );

  // Commented-out Popover and similarly-named components pass
  assert.equal(
    checkNshNoPopoverTriggerOnPress(
      'apps/NSH/src/views/Foo.tsx',
      '/* <Popover onOpenChange={fn} trigger={<Button onPress={fn} />} /> */\n<PopoverContent onOpenChange={fn} trigger={<Button onPress={fn} />} />',
    ).length,
    0,
  );

  // Opt-out comments (above onPress or above Popover) suppress the error
  const optOutOnPress = [
    '<Popover',
    '  onOpenChange={({ open }) => openSig.set(open)}',
    '  trigger={',
    '    <Button',
    '      // repo-lint-disable-next-line nsh-no-popover-trigger-onpress',
    '      onPress={() => trackTelemetry()}',
    '    />',
    '  }',
    '/>',
  ].join('\n');
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/Foo.tsx', optOutOnPress).length,
    0,
  );

  const optOutOnPopover = [
    '// repo-lint-disable-next-line nsh-no-popover-trigger-onpress',
    '<Popover onOpenChange={fn} trigger={<Button onPress={track} />} />',
  ].join('\n');
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/Foo.tsx', optOutOnPopover).length,
    0,
  );

  // Scope exclusions: *.test.tsx, *TestHarness.tsx, non-.tsx, and non-NSH paths
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/WorkspaceView.test.tsx', badUpdate).length,
    0,
  );
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/WorkspaceTestHarness.tsx', badUpdate).length,
    0,
  );
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/NSH/src/views/helper.ts', badUpdate).length,
    0,
  );
  assert.equal(
    checkNshNoPopoverTriggerOnPress('apps/web/src/views/WorkspaceView.tsx', badUpdate).length,
    0,
  );
});

test('nsh-no-emoji-in-ui blocks emojis and forbidden raw glyphs, ignores comments, and honors opt-out', () => {
  const badUi = [
    'export function Toolbar() {',
    '  // Comment with 🚀 🔗 ★ ☆ ☺ 🖼 ☐ ❝ ✕ ⋮ must be ignored',
    '  /* Multi-line block comment',
    '     with 🎉 and ⋮⋮ must also be ignored */',
    '  {/* JSX comment `⋮⋮` and ☆ / ★ must be ignored */}',
    '  const url = "https://example.com"; const link = "🔗";',
    '  return (',
    '    <View>',
    '      <Text>🚀</Text>',
    '      <Text>{pinned ? "★" : "☆"}</Text>',
    '      <Text>☺</Text>',
    '      <Text>🖼</Text>',
    '      <Text>☐</Text>',
    '      <Text>❝</Text>',
    '      <Text>✕</Text>',
    '      <Text>⋮⋮</Text>',
    '    </View>',
    '  );',
    '}',
  ].join('\n');

  const hits = checkNshNoEmojiInUi('apps/NSH/src/views/workspace/chrome/WorkspacePageChrome.tsx', badUi);
  assert.equal(hits.length, 9);
  assert.deepEqual(
    hits.map((h) => h.line),
    [6, 9, 10, 11, 12, 13, 14, 15, 16],
  );
  for (const h of hits) {
    assert.equal(h.rule, 'nsh-no-emoji-in-ui');
    assert.match(h.message, /Use monochrome <ToneIcon name='\.\.\.' \/> instead/);
  }
  assert.match(hits[0].message, /🔗/);
  assert.match(hits[1].message, /🚀/);
  assert.match(hits[2].message, /★/);
  assert.match(hits[2].message, /☆/);
  assert.match(hits[8].message, /⋮/);

  // Opt-out comment suppresses only the immediately following line
  const withOptOut = [
    'export const x = (',
    '  <View>',
    '    // repo-lint-disable-next-line nsh-no-emoji-in-ui',
    '    <Text>🚀</Text>',
    '    {/* repo-lint-disable-next-line nsh-no-emoji-in-ui */}',
    '    <Text>★</Text>',
    '    <Text>🔗</Text>',
    '  </View>',
    ');',
  ].join('\n');
  const optHits = checkNshNoEmojiInUi('apps/NSH/src/shell/TitleBar.tsx', withOptOut);
  assert.equal(optHits.length, 1);
  assert.equal(optHits[0].line, 7);
  assert.match(optHits[0].message, /🔗/);

  // Clean UI code with CJK, shortcuts, and ToneIcon passes
  const cleanUi = [
    'export function Clean() {',
    '  return (',
    '    <Button accessibilityLabel="Copy link">',
    '      <ToneIcon name="link" size={14} />',
    '      <Text>复制链接 · ⌘K / ⌘⇧R → 已完成 ×</Text>',
    "      <Text>Don't panic</Text> // trailing comment 🔗",
    '    </Button>',
    '  );',
    '}',
  ].join('\n');
  assert.equal(checkNshNoEmojiInUi('apps/NSH/src/ui/Clean.tsx', cleanUi).length, 0);

  // Scope checks: views, shell, ui .tsx checked; tests, TestHarness, lib, and apps/web excluded
  assert.equal(checkNshNoEmojiInUi('apps/NSH/src/shell/Bar.tsx', '<Text>🔥</Text>').length, 1);
  assert.equal(checkNshNoEmojiInUi('apps/NSH/src/ui/Badge.tsx', '<Text>🔥</Text>').length, 1);
  assert.equal(checkNshNoEmojiInUi('apps/NSH/src/views/Foo.test.tsx', '<Text>🔥</Text>').length, 0);
  assert.equal(
    checkNshNoEmojiInUi('apps/NSH/src/views/WorkspaceTestHarness.tsx', '<Text>🔥</Text>').length,
    0,
  );
  assert.equal(checkNshNoEmojiInUi('apps/NSH/src/lib/i18n.tsx', '<Text>🔥</Text>').length, 0);
  assert.equal(checkNshNoEmojiInUi('apps/web/src/views/Chat.tsx', '<Text>🔥</Text>').length, 0);
});

test('lintRepo wires nsh-no-popover-trigger-onpress and nsh-no-emoji-in-ui into full-repo scan', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'apps/NSH/src/views/BadPopover.tsx',
      [
        'export const Bad = () => (',
        '  <Popover',
        '    open={open()}',
        '    onOpenChange={({ open: next }) => open.set(next)}',
        '    trigger={<Button onPress={() => open.update((v) => !v)}><Text>🔗</Text></Button>}',
        '  />',
        ');',
      ].join('\n'),
    );

    const findings = lintRepo({ rootDir: dir, staged: false });
    const popoverHit = findings.find((f) => f.rule === 'nsh-no-popover-trigger-onpress');
    const emojiHit = findings.find((f) => f.rule === 'nsh-no-emoji-in-ui');

    assert.ok(popoverHit, `expected nsh-no-popover-trigger-onpress, got: ${JSON.stringify(findings)}`);
    assert.equal(popoverHit.file, 'apps/NSH/src/views/BadPopover.tsx');
    assert.equal(popoverHit.line, 5);

    assert.ok(emojiHit, `expected nsh-no-emoji-in-ui, got: ${JSON.stringify(findings)}`);
    assert.equal(emojiHit.file, 'apps/NSH/src/views/BadPopover.tsx');
    assert.equal(emojiHit.line, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repo-lint flags raw prompt envelopes pasted into public docs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-lint-prompt-'));
  try {
    writeFile(
      dir,
      'docs/sample.md',
      [
        '---',
        'description: Sample doc.',
        '---',
        '# Sample',
        '<USER_REQUEST>secret paste</USER_REQUEST>',
      ].join('\n'),
    );
    const findings = lintRepo({ rootDir: dir, staged: false });
    const hit = findings.find((f) => f.rule === 'docs-raw-prompt');
    assert.ok(hit, `expected docs-raw-prompt, got: ${JSON.stringify(findings)}`);
    assert.equal(hit.file, 'docs/sample.md');
    assert.equal(hit.line, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRepo --staged also runs architecture gates (SQL ownership, migrate-lint, file-size-ratchet)', () => {
  const dir = makeTempDir();
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });

    writeFile(
      dir,
      'server/crates/fdbase-mod-tables/src/repo.rs',
      'pub fn leak() { let _ = "SELECT * FROM kb_documents"; }\n',
    );
    writeFile(
      dir,
      'server/migrations/0041_bad_rename.sql',
      'ALTER TABLE data_tables RENAME COLUMN a TO b;\n',
    );
    writeFile(dir, 'apps/web/src/Huge.tsx', 'export const x = 1;\n'.repeat(405));
    execFileSync('git', ['add', '.'], { cwd: dir });

    const stagedFindings = lintRepo({ rootDir: dir, staged: true });
    const rules = new Set(stagedFindings.map((f) => f.rule));
    assert.ok(rules.has('sql-ownership-cross-module'), `expected sql-ownership-cross-module, got: ${[...rules]}`);
    assert.ok(rules.has('migrate-no-destructive'), `expected migrate-no-destructive, got: ${[...rules]}`);
    assert.ok(rules.has('file-size-ratchet'), `expected file-size-ratchet, got: ${[...rules]}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repo-lint rejects hardcoded px UI font sizes in NSH and Web outside theme.css', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'apps/NSH/src/views/Sample.tsx',
      'export const A = () => <Text class="text-[11px]">tiny</Text>;\n',
    );
    writeFile(
      dir,
      'apps/web/src/views/sample.css',
      '.label { font-size: 13px; }\n',
    );
    writeFile(
      dir,
      'apps/web/src/styles/theme.css',
      ':root { --ui-font-size: 14px; font-size: 14px; }\n',
    );

    const findings = lintRepo({ rootDir: dir, staged: false }).filter(
      (f) => f.rule === 'no-hardcoded-font-size',
    );
    assert.equal(findings.length, 2, `expected 2 findings, got: ${JSON.stringify(findings)}`);
    assert.equal(findings[0].file, 'apps/NSH/src/views/Sample.tsx');
    assert.equal(findings[1].file, 'apps/web/src/views/sample.css');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repo-lint enforces NSH font-weight guardrails (no-nsh-font-semibold, no-nsh-font-bold, no-nsh-tertiary-weighted, no-nsh-xs-semibold)', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'apps/NSH/src/views/Violations.tsx',
      [
        'export const BadBold = () => <Text class="text-xl font-bold text-foreground">Title</Text>;',
        'export const BadSemibold = () => <Text class="text-lg font-semibold text-foreground">Header</Text>;',
        'export const BadTertiary = () => <Text class="text-sm font-medium text-ink-tertiary">Meta</Text>;',
        'export const BadTemplateTertiary = (disabled: boolean) => (',
        '  <Text class={`text-sm font-medium ${disabled ? "text-ink-tertiary" : "text-foreground"}`}>-</Text>',
        ');',
        'export const BadXsSemibold = () => <Text class="text-xs font-semibold text-foreground">Pill</Text>;',
        'export const BadTemplateXs = (sm: boolean) => (',
        '  <Text class={`${sm ? "text-xs" : "text-sm"} font-semibold text-ink-secondary`}>AB</Text>',
        ');',
      ].join('\n') + '\n',
    );
    writeFile(
      dir,
      'apps/NSH/src/views/ValidAndEscaped.tsx',
      [
        // Mutually exclusive ternary branches must NOT trigger false positives
        'export const GoodTernary = (active: boolean) => (',
        '  <Text class={`text-sm ${active ? "font-medium text-foreground" : "text-ink-tertiary"}`}>Tab</Text>',
        ');',
        // placeholder:text-ink-tertiary must NOT trigger text-ink-tertiary rule
        'export const GoodPlaceholder = () => (',
        '  <Input class="text-xl font-medium text-foreground placeholder:text-ink-tertiary" />',
        ');',
        // JSX text apostrophes & regex literals containing backticks must NOT desync scanning
        'const FENCE_RE = /```[a-z]*\\n?/g;',
        'const SHELL_RE = /[;|`<>]/;',
        'export const GoodApostrophe = () => (',
        '  <View><Text>Don\'t panic</Text><Text class={`text-base ${FENCE_RE ? "font-medium" : ""} text-foreground`}>Title</Text><Text class="text-sm text-ink-tertiary">Sub</Text></View>',
        ');',
        // Escape hatches via repo-lint-disable-next-line
        '// repo-lint-disable-next-line no-nsh-font-bold -- user document bold mark',
        'export const EscapedBold = () => <Text class="font-bold text-foreground">Doc</Text>;',
        '// repo-lint-disable-next-line no-nsh-font-semibold -- user document heading',
        'export const EscapedSemibold = () => <Text class="text-xl font-semibold text-foreground">H1</Text>;',
        '// repo-lint-disable-next-line no-nsh-tertiary-weighted -- intentional test escape',
        'export const EscapedTert = () => <Text class="text-sm font-medium text-ink-tertiary">Note</Text>;',
        '// repo-lint-disable-next-line no-nsh-xs-semibold no-nsh-font-semibold -- intentional test escape',
        'export const EscapedXs = () => <Text class="text-xs font-semibold text-foreground">KPI</Text>;',
      ].join('\n') + '\n',
    );
    // Pure Markdown/RichEditor prose theme files are allowlisted for font-semibold
    writeFile(
      dir,
      'apps/NSH/src/ui/markdownPreset.ts',
      'export const MD = { heading1: "text-xl font-semibold text-foreground" };\n',
    );
    writeFile(
      dir,
      'apps/NSH/src/views/pages/pagesEditorTheme.ts',
      'export const PG = { h1: "text-2xl font-semibold text-foreground", bold: "font-semibold text-foreground" };\n',
    );
    // Test files are exempt from UI chrome weight lints
    writeFile(
      dir,
      'apps/NSH/src/views/Sample.test.tsx',
      'export const T = () => <Text class="text-xs font-bold font-semibold text-ink-tertiary">test</Text>;\n',
    );

    const allFindings = lintRepo({ rootDir: dir, staged: false });
    const weightRules = new Set([
      'no-nsh-font-semibold',
      'no-nsh-font-bold',
      'no-nsh-tertiary-weighted',
      'no-nsh-xs-semibold',
    ]);
    const findings = allFindings.filter((f) => weightRules.has(f.rule));
    assert.equal(findings.length, 8, `expected 8 findings, got: ${JSON.stringify(findings)}`);
    assert.deepEqual(
      findings.map((f) => [f.file, f.rule, f.line]),
      [
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-font-bold', 1],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-font-semibold', 2],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-tertiary-weighted', 3],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-tertiary-weighted', 5],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-font-semibold', 7],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-xs-semibold', 7],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-font-semibold', 9],
        ['apps/NSH/src/views/Violations.tsx', 'no-nsh-xs-semibold', 9],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no-aws-lc-rs-dep blocks aws-lc-rs, aws-lc-sys, and aws-lc features in Cargo.toml & Cargo.lock', () => {
  const badToml = `
[package]
name = "fdbase-calendar-sync"
description = "Clean TLS (zero aws-lc-rs)."

[dependencies]
aws-lc-rs = "1.12"
aliased = { package = "aws-lc-sys", version = "0.25" }
rustls = { version = "0.23", features = [
    "aws_lc_rs",
    "tls12",
] }

[dependencies.aws-lc-fips-sys]
version = "0.13"

[features]
bad-tls = ["hyper-rustls/aws-lc-rs", "dep:aws-lc-rs"]
`;
  const hits = checkNoAwsLcRsDep('server/crates/fdbase-calendar-sync/Cargo.toml', badToml);
  assert.equal(hits.length, 6, `expected 6 findings, got: ${JSON.stringify(hits)}`);
  for (const h of hits) {
    assert.equal(h.rule, 'no-aws-lc-rs-dep');
    assert.match(h.message, /rustls \+ ring/i);
    assert.match(h.message, /hyper-rustls/);
    assert.match(h.message, /Fix:/);
  }

  const okToml = `
[package]
name = "fdbase-calendar-sync"
description = "Zero aws-lc-rs, rustls + ring only."

# TLS & Cryptography (explicitly ring provider, NO aws-lc-rs)
[workspace.dependencies]
rustls = { version = "0.23", default-features = false, features = ["ring", "std", "tls12"] }
hyper-rustls = { version = "0.27", default-features = false, features = ["ring", "http1", "http2", "tls12", "webpki-tokio"] }
`;
  assert.equal(checkNoAwsLcRsDep('server/Cargo.toml', okToml).length, 0);
  assert.equal(checkNoAwsLcRsDep('docs/archive/old/Cargo.toml', badToml).length, 0);
  assert.equal(checkNoAwsLcRsDep('server/target/debug/Cargo.toml', badToml).length, 0);

  const badLock = `
[[package]]
name = "hyper-rustls"
version = "0.27.11"
dependencies = [
 "aws-lc-rs",
]

[[package]]
name = "aws-lc-rs"
version = "1.12.0"
dependencies = [
 "aws-lc-sys",
]

[[package]]
name = "aws-lc-sys"
version = "0.25.0"
`;
  const lockHits = checkNoAwsLcRsDep('server/Cargo.lock', badLock);
  assert.equal(lockHits.length, 2);
  assert.ok(lockHits.every((h) => h.rule === 'no-aws-lc-rs-dep'));
  assert.match(lockHits[0].message, /referenced by: hyper-rustls/);
  assert.match(lockHits[1].message, /referenced by: aws-lc-rs/);

  const okLock = `
[[package]]
name = "hyper-rustls"
version = "0.27.11"
dependencies = [
 "rustls",
]

[[package]]
name = "ring"
version = "0.17.14"
`;
  assert.equal(checkNoAwsLcRsDep('apps/NSH/Cargo.lock', okLock).length, 0);
});

test('no-copyleft-calendar-crates blocks fast-dav-rs, pimsync, vstorage, and stalwart deps in Cargo.toml & Cargo.lock', () => {
  const badToml = `
[package]
name = "fdbase-calendar-sync"
description = "Clean-room engine; never use fast-dav-rs, pimsync, vstorage, or stalwart."

[dependencies]
fast-dav-rs = "0.5"
my-sync = { package = "pimsync", version = "0.1" }
calcard = {
    git = "https://github.com/stalwartlabs/stalwart",
    rev = "deadbeef",
}

[dependencies.vstorage]
version = "0.2"

[patch.crates-io]
calcard-alt = { git = "https://github.com/stalwartlabs/calcard.git" }

[features]
bad = ["dep:fast-dav-rs", "stalwart/jmap"]
`;
  const hits = checkNoCopyleftCalendarCrates('server/crates/fdbase-calendar-sync/Cargo.toml', badToml);
  assert.equal(hits.length, 7, `expected 7 findings, got: ${JSON.stringify(hits)}`);
  for (const h of hits) {
    assert.equal(h.rule, 'no-copyleft-calendar-crates');
    assert.match(h.message, /libdav/);
    assert.match(h.message, /calcard-next/);
    assert.match(h.message, /Fix:/);
  }
  assert.match(hits[0].message, /LGPL-3\.0/);
  assert.match(hits[1].message, /EUPL-1\.2/);
  assert.match(hits[2].message, /AGPL-3\.0/);

  const okToml = `
[package]
name = "fdbase-calendar-sync"
description = "No fast-dav-rs, no pimsync, no stalwart."

# Permissive ADR-0011 stack only (not fast-dav-rs / pimsync / vstorage / stalwart)
[dependencies]
libdav = "0.11"
calcard-next = "=0.3.1"
calcard-fork = { package = "calcard-next", git = "https://github.com/EvanCarroll/calcard-next", rev = "abc123" }
rrule = "0.14"
tyme4rs = "1.5"
`;
  assert.equal(checkNoCopyleftCalendarCrates('server/crates/fdbase-calendar-sync/Cargo.toml', okToml).length, 0);
  assert.equal(checkNoCopyleftCalendarCrates('docs/archive/old/Cargo.toml', badToml).length, 0);

  const badLock = `
[[package]]
name = "fdbase-calendar-sync"
version = "0.1.0"
dependencies = [
 "fast-dav-rs",
 "vstorage",
 "calcard",
]

[[package]]
name = "fast-dav-rs"
version = "0.5.0"

[[package]]
name = "vstorage"
version = "0.2.0"

[[package]]
name = "calcard"
version = "0.3.0"
source = "git+https://github.com/stalwartlabs/stalwart?rev=deadbeef#deadbeef"
`;
  const lockHits = checkNoCopyleftCalendarCrates('server/Cargo.lock', badLock);
  assert.equal(lockHits.length, 3, `expected 3 lock findings, got: ${JSON.stringify(lockHits)}`);
  assert.ok(lockHits.every((h) => h.rule === 'no-copyleft-calendar-crates'));
  assert.match(lockHits[0].message, /fast-dav-rs.*LGPL-3\.0/);
  assert.match(lockHits[1].message, /vstorage.*EUPL-1\.2/);
  assert.match(lockHits[2].message, /stalwart.*AGPL-3\.0/);

  const okLock = `
[[package]]
name = "libdav"
version = "0.11.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "calcard-next"
version = "0.3.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
  assert.equal(checkNoCopyleftCalendarCrates('plugins/Cargo.lock', okLock).length, 0);
});

test('lintRepo wires no-aws-lc-rs-dep and no-copyleft-calendar-crates across server, NSH, and plugins manifests', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'server/Cargo.toml',
      '[workspace.dependencies]\naws-lc-rs = "1.12"\n',
    );
    writeFile(
      dir,
      'apps/NSH/Cargo.lock',
      '[[package]]\nname = "aws-lc-sys"\nversion = "0.25.0"\n',
    );
    writeFile(
      dir,
      'plugins/Cargo.toml',
      '[dependencies]\nfast-dav-rs = "0.5"\n',
    );
    writeFile(
      dir,
      'server/crates/fdbase-calendar-sync/Cargo.toml',
      '[dependencies]\ncalcard = { git = "https://github.com/stalwartlabs/stalwart" }\n',
    );

    const findings = lintRepo({ rootDir: dir, staged: false });
    const awsHits = findings.filter((f) => f.rule === 'no-aws-lc-rs-dep');
    const copyleftHits = findings.filter((f) => f.rule === 'no-copyleft-calendar-crates');

    assert.equal(awsHits.length, 2, `expected 2 aws-lc findings, got: ${JSON.stringify(awsHits)}`);
    assert.deepEqual(
      awsHits.map((h) => h.file).sort(),
      ['apps/NSH/Cargo.lock', 'server/Cargo.toml'],
    );

    assert.equal(copyleftHits.length, 2, `expected 2 copyleft findings, got: ${JSON.stringify(copyleftHits)}`);
    assert.deepEqual(
      copyleftHits.map((h) => h.file).sort(),
      ['plugins/Cargo.toml', 'server/crates/fdbase-calendar-sync/Cargo.toml'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('locale-packs-parity detects missing/mismatched keys and checksum drift, and passes after syncLocalePacks', () => {
  const dir = makeTempDir();
  try {
    writeFile(
      dir,
      'apps/NSH/src/lib/i18n/locales/extraZh.ts',
      'export const extraZh = { "calendar.lunar": "显示农历与节气" } as const;\n',
    );
    writeFile(
      dir,
      'apps/NSH/src/lib/i18n/locales/zh-CN.ts',
      'import { extraZh } from "./extraZh";\nexport const zhCN = { "nav.home": "主页", ...extraZh } as const;\n',
    );
    writeFile(
      dir,
      'apps/NSH/src/lib/i18n/locales/en.ts',
      'export const en = { "nav.home": "Home", "calendar.lunar": "Show Lunar & Solar Terms" } as const;\n',
    );
    writeFile(
      dir,
      'plugins/locales/zh-CN.json',
      JSON.stringify({ schema_version: 'fdbase.locale.pack/v1', locale: 'zh-CN', messages: { 'nav.home': '首页' } }, null, 2) + '\n',
    );
    writeFile(
      dir,
      'plugins/locales/en.json',
      JSON.stringify({ schema_version: 'fdbase.locale.pack/v1', locale: 'en', messages: { 'nav.home': 'Home' } }, null, 2) + '\n',
    );
    writeFile(
      dir,
      'plugins/registry/entries/locales/locale-zh-cn.json',
      JSON.stringify({ id: 'fdbase.locale.zh-cn', artifacts: { localeJson: { sha256: '0'.repeat(64), sizeBytes: 1 } } }, null, 2) + '\n',
    );
    writeFile(
      dir,
      'plugins/registry/entries/locales/locale-en.json',
      JSON.stringify({ id: 'fdbase.locale.en', artifacts: { localeJson: { sha256: '0'.repeat(64), sizeBytes: 1 } } }, null, 2) + '\n',
    );
    writeFile(
      dir,
      'apps/NSH/src/lib/i18n/packs.ts',
      `export const OFFICIAL_LOCALE_CATALOG = [
  { id: "zh-CN", sha256: "${'0'.repeat(64)}", sizeBytes: 1 },
  { id: "en", sha256: "${'0'.repeat(64)}", sizeBytes: 1 },
];\n`,
    );

    const drifted = checkLocalePacksParity({ rootDir: dir });
    assert.ok(drifted.length >= 6, `expected drift findings across json/registry/packs.ts, got: ${JSON.stringify(drifted)}`);
    assert.ok(drifted.every((f) => f.rule === 'locale-packs-parity'));
    assert.ok(drifted.some((f) => f.file === 'plugins/locales/zh-CN.json' && /missing key/.test(f.message) && /value mismatch/.test(f.message)));
    assert.ok(drifted.some((f) => f.file === 'plugins/registry/entries/locales/locale-zh-cn.json'));
    assert.ok(drifted.some((f) => f.file === 'apps/NSH/src/lib/i18n/packs.ts'));

    // Also wired into lintRepo
    const lintHits = lintRepo({ rootDir: dir, staged: false }).filter((f) => f.rule === 'locale-packs-parity');
    assert.equal(lintHits.length, drifted.length);

    // Syncing brings everything back to 0 findings
    syncLocalePacks({ rootDir: dir });
    assert.deepEqual(checkLocalePacksParity({ rootDir: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin-sdk-schema-ssot blocks duplicate schema definitions in fdbase-plugin-sdk', () => {
  const bad = [
    'pub struct ManifestV2 { pub id: String }',
    'pub enum UiSlot { HomeWidget }',
    '#[cfg(test)]',
    'mod tests {',
    '    struct ManifestV2 {}',
    '}',
  ].join('\n');
  const hits = checkPluginSdkSchemaSsot('plugins/crates/fdbase-plugin-sdk/src/manifest.rs', bad);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].rule, 'plugin-sdk-schema-ssot');
  assert.match(hits[0].message, /ManifestV2/);
  assert.match(hits[1].message, /UiSlot/);

  const ok = 'pub use fdbase_ext_schema::{ManifestV2, UiSlot};\n';
  assert.deepEqual(
    checkPluginSdkSchemaSsot('plugins/crates/fdbase-plugin-sdk/src/manifest.rs', ok),
    [],
  );
  assert.deepEqual(
    checkPluginSdkSchemaSsot('server/crates/fdbase-ext-schema/src/types.rs', bad),
    [],
  );
});
