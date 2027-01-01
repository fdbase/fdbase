#!/usr/bin/env node
/**
 * Guardrail enforcing `FDBASE_REFUSE_REAL_AGENTS=1` so automated tests never
 * accidentally invoke a developer's real `claude`, `codex`, or `pi` CLI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const STANDIN_BIN_DIR = path.resolve(__dirname);
export const MANAGED_AGENT_CLIS = Object.freeze(['claude', 'codex', 'pi']);

/**
 * Checks whether a candidate binary path resides inside the stand-in fixtures dir.
 */
export function isStandinBinaryPath(binPath, standinDir = STANDIN_BIN_DIR) {
  if (!binPath || typeof binPath !== 'string') return false;
  const resolvedBin = path.resolve(binPath);
  const resolvedDir = path.resolve(standinDir);
  return resolvedBin.startsWith(`${resolvedDir}${path.sep}`);
}

/**
 * Validates that when `FDBASE_REFUSE_REAL_AGENTS` is enabled ("1" / "true"),
 * every resolved agent binary points to the stand-in directory and no log line
 * reports invoking a non-standin agent CLI.
 *
 * Returns `{ ok: boolean, violations: Array<{ cli, path?, reason }> }`.
 */
export function checkRefuseRealAgents({
  env = process.env,
  resolvedBinaries = {},
  logText = '',
  standinDir = STANDIN_BIN_DIR,
} = {}) {
  const rawFlag = String(env?.FDBASE_REFUSE_REAL_AGENTS ?? '').trim().toLowerCase();
  const enforced = rawFlag === '1' || rawFlag === 'true' || rawFlag === 'yes';
  if (!enforced) {
    return { ok: true, enforced: false, violations: [] };
  }

  const violations = [];

  for (const [cli, binPath] of Object.entries(resolvedBinaries)) {
    if (!MANAGED_AGENT_CLIS.includes(cli)) continue;
    if (!isStandinBinaryPath(binPath, standinDir)) {
      violations.push({
        cli,
        path: binPath,
        reason: `[FDBASE_REFUSE_REAL_AGENTS] Refused real agent binary for "${cli}": "${binPath}" is outside stand-in dir "${standinDir}". Prepend "${standinDir}" to PATH or FDBASE_PATH_FIRST.`,
      });
    }
  }

  for (const rawLine of String(logText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /invoking real agent|real_agent_detected/i.test(line) ||
      (/\/(?:usr\/local|opt\/homebrew|\.npm-global|\.local)\/bin\/(claude|codex|pi)\b/.test(line) &&
        !line.includes('standin'))
    ) {
      violations.push({
        cli: 'log',
        reason: `[FDBASE_REFUSE_REAL_AGENTS] Log indicates real agent CLI invocation: ${line}`,
      });
    }
  }

  return { ok: violations.length === 0, enforced: true, violations };
}

/**
 * Resolves a CLI name from `env.PATH` (with optional `FDBASE_PATH_FIRST` prefix)
 * and enforces `FDBASE_REFUSE_REAL_AGENTS=1`.
 */
export function resolveAndGuardAgentCli(cli, env = process.env, standinDir = STANDIN_BIN_DIR) {
  const searchParts = [
    ...(env.FDBASE_PATH_FIRST ? env.FDBASE_PATH_FIRST.split(path.delimiter) : []),
    ...(env.PATH ? env.PATH.split(path.delimiter) : []),
  ].filter(Boolean);

  let found = null;
  for (const dir of searchParts) {
    const candidate = path.join(dir, cli);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      found = candidate;
      break;
    } catch {
      // continue searching PATH
    }
  }

  if (!found) {
    return { ok: false, path: null, violations: [{ cli, reason: `CLI "${cli}" not found in PATH` }] };
  }

  const guard = checkRefuseRealAgents({
    env,
    resolvedBinaries: { [cli]: found },
    standinDir,
  });
  return { ok: guard.ok, path: found, violations: guard.violations };
}
