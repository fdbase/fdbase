import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { formatTailLines, parseArgs, runGate } from './run-gate.mjs';

test('parseArgs parses --name and command after --', () => {
  const parsed = parseArgs(['--name', 'repo-lint', '--', 'node', 'tools/repo-lint.mjs']);
  assert.deepEqual(parsed, {
    name: 'repo-lint',
    cmd: 'node',
    args: ['tools/repo-lint.mjs'],
  });

  const parsedEq = parseArgs(['--name=clippy', '--', 'cargo', 'clippy']);
  assert.equal(parsedEq.name, 'clippy');
  assert.equal(parsedEq.cmd, 'cargo');

  assert.throws(() => parseArgs(['--name', 'x']), /Usage/);
  assert.throws(() => parseArgs(['--', 'echo', 'hi']), /--name/);
});

test('formatTailLines caps output to last 25 non-empty lines and 180 chars per line', () => {
  const lines = [];
  for (let i = 1; i <= 40; i++) {
    lines.push(`line-${i}-${'x'.repeat(200)}`);
    lines.push('   ');
  }
  const formatted = formatTailLines(lines.join('\n'));
  assert.equal(formatted.length, 25);
  assert.ok(formatted[0].startsWith('line-16-'));
  assert.ok(formatted[24].startsWith('line-40-'));
  for (const l of formatted) {
    assert.ok(l.length <= 180);
    assert.ok(l.endsWith('…'));
  }
});

test('runGate returns single PASS line on exit 0 without creating a log file', async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-rungate-pass-'));
  try {
    const res = await runGate({
      name: 'echo-ok',
      cmd: process.execPath,
      args: ['-e', 'console.log("noisy output\\n".repeat(50))'],
      logDir,
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.summary, /^\[PASS\] echo-ok \(\d+(?:\.\d+)?m?s\)$/);
    assert.equal(res.logPath, null);
    assert.equal(res.tailLines.length, 0);
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('runGate writes full log and truncates tail on non-zero exit', async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-rungate-fail-'));
  try {
    const res = await runGate({
      name: 'failing-step',
      cmd: process.execPath,
      args: [
        '-e',
        'for (let i = 1; i <= 35; i++) console.error("err-" + i + "-" + "a".repeat(190)); process.exit(3);',
      ],
      logDir,
    });
    assert.equal(res.exitCode, 3);
    assert.match(res.summary, /^\[FAIL\] failing-step \(exit=3, .+\) — full log: /);
    assert.ok(res.logPath && fs.existsSync(res.logPath));
    const fullLog = fs.readFileSync(res.logPath, 'utf8');
    assert.match(fullLog, /err-1-/);
    assert.match(fullLog, /err-35-/);
    assert.equal(res.tailLines.length, 25);
    assert.ok(res.tailLines[0].startsWith('err-11-'));
    assert.ok(res.tailLines[24].startsWith('err-35-'));
    assert.ok(res.tailLines.every((l) => l.length <= 180));
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});
