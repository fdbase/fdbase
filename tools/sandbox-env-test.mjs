import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanSandbox, computeSandboxSpec, formatShellExports, initSandbox } from './sandbox-env.mjs';

test('computeSandboxSpec returns default main config when .git is a directory', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-sb-main-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'));
    const spec = computeSandboxSpec(tmp, { homeDir: tmp });
    assert.equal(spec.mode, 'main');
    assert.equal(spec.server_port, 8080);
    assert.equal(spec.web_port, 5173);
    assert.equal(spec.db_name, 'fdbase');
    assert.equal(spec.bind_addr, '127.0.0.1:8080');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeSandboxSpec isolates ports, db name, and data_dir for linked worktrees', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-sb-wt-'));
  try {
    const wtA = path.join(tmp, 'feat-auth');
    const wtB = path.join(tmp, 'fix-tables');
    fs.mkdirSync(wtA);
    fs.mkdirSync(wtB);
    fs.writeFileSync(path.join(wtA, '.git'), 'gitdir: /tmp/fake\n');
    fs.writeFileSync(path.join(wtB, '.git'), 'gitdir: /tmp/fake2\n');

    const a1 = computeSandboxSpec(wtA, { homeDir: tmp });
    const a2 = computeSandboxSpec(wtA, { homeDir: tmp });
    const b = computeSandboxSpec(wtB, { homeDir: tmp });

    assert.equal(a1.mode, 'worktree');
    assert.deepEqual(a1, a2);
    assert.ok(a1.server_port >= 8100 && a1.server_port < 8200);
    assert.ok(a1.web_port >= 5200 && a1.web_port < 5300);
    assert.match(a1.db_name, /^fdbase_wt_feat_auth_[0-9a-f]{4}$/);
    assert.ok(a1.database_url.endsWith(`/${a1.db_name}`));
    assert.notEqual(a1.db_name, b.db_name);

    const exportsText = formatShellExports(a1);
    assert.match(exportsText, /export FDBASE_BIND_ADDR='127\.0\.0\.1:81\d\d'/);
    assert.match(exportsText, /export VITE_PORT='52\d\d'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('initSandbox and cleanSandbox create and clean metadata without touching main', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-sb-life-'));
  try {
    const mainDir = path.join(tmp, 'main-repo');
    fs.mkdirSync(path.join(mainDir, '.git'), { recursive: true });
    const mainClean = cleanSandbox(mainDir, { skipDb: true, skipPorts: true, homeDir: tmp });
    assert.equal(mainClean.status, 'skipped_main');

    const wtDir = path.join(tmp, 'wt-demo');
    fs.mkdirSync(wtDir);
    fs.writeFileSync(path.join(wtDir, '.git'), 'gitdir: /tmp/fake\n');

    const init = initSandbox(wtDir, { skipDb: true, homeDir: tmp });
    assert.equal(init.status, 'ready');
    assert.ok(fs.existsSync(path.join(init.data_dir, 'sandbox.json')));
    assert.ok(!fs.existsSync(path.join(wtDir, '.fdbase-sandbox.json')));
    assert.ok(fs.existsSync(init.data_dir));

    const cleaned = cleanSandbox(wtDir, { skipDb: true, skipPorts: true, homeDir: tmp });
    assert.equal(cleaned.status, 'cleaned');
    assert.ok(!fs.existsSync(init.data_dir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
