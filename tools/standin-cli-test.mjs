import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  STANDIN_BIN_DIR,
  checkRefuseRealAgents,
  resolveAndGuardAgentCli,
} from '../apps/NSH/edge/tests/fixtures/bin/guard.mjs';

test('stand-in claude, codex, and pi CLIs are executable and return deterministic output', () => {
  for (const cli of ['claude', 'codex', 'pi']) {
    const binPath = path.join(STANDIN_BIN_DIR, cli);
    fs.accessSync(binPath, fs.constants.X_OK);
    const ver = execFileSync(binPath, ['--version'], { encoding: 'utf8' }).trim();
    assert.match(ver, /standin/i, `${cli} --version must identify as stand-in`);
  }

  // Claude stream-json output
  const claudeOut = execFileSync(path.join(STANDIN_BIN_DIR, 'claude'), ['-p', 'hello'], {
    encoding: 'utf8',
  });
  assert.match(claudeOut, /"standin":true/);
  assert.match(claudeOut, /\[standin:claude\] hello/);

  // Codex app-server rateLimits JSON-RPC
  const codexRpc = execFileSync(path.join(STANDIN_BIN_DIR, 'codex'), ['app-server'], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'account/rateLimits/read' })}\n`,
    encoding: 'utf8',
  });
  assert.match(codexRpc, /"id":7/);
  assert.match(codexRpc, /"usedPct":18/);

  // Pi RPC JSONL
  const piRpc = execFileSync(path.join(STANDIN_BIN_DIR, 'pi'), ['rpc'], {
    input: `${JSON.stringify({ id: 'p1', text: 'ping' })}\n`,
    encoding: 'utf8',
  });
  assert.match(piRpc, /\[standin:pi\] ping/);
});

test('FDBASE_REFUSE_REAL_AGENTS=1 blocks real CLI paths and allows stand-in fixtures', () => {
  const standinEnv = {
    FDBASE_REFUSE_REAL_AGENTS: '1',
    FDBASE_PATH_FIRST: STANDIN_BIN_DIR,
    PATH: process.env.PATH,
  };
  const ok = resolveAndGuardAgentCli('claude', standinEnv);
  assert.equal(ok.ok, true);
  assert.equal(ok.path, path.join(STANDIN_BIN_DIR, 'claude'));

  // Negative test: explicitly pointing to a real CLI path MUST be blocked
  const blocked = checkRefuseRealAgents({
    env: { FDBASE_REFUSE_REAL_AGENTS: '1' },
    resolvedBinaries: { claude: '/opt/homebrew/bin/claude' },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.violations.length, 1);
  assert.match(blocked.violations[0].reason, /\[FDBASE_REFUSE_REAL_AGENTS\]/);

  // Negative test: real CLI path in execution logs MUST be flagged
  const logBlocked = checkRefuseRealAgents({
    env: { FDBASE_REFUSE_REAL_AGENTS: '1' },
    logText: 'spawned /usr/local/bin/codex --exec',
  });
  assert.equal(logBlocked.ok, false);
  assert.match(logBlocked.violations[0].reason, /\[FDBASE_REFUSE_REAL_AGENTS\]/);
});
