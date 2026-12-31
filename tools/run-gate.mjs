#!/usr/bin/env node
/**
 * Concise gate runner for AI-native workflows (Rule 14 — protect context from log explosion).
 *
 * Usage:
 *   node tools/run-gate.mjs --name <step> -- <cmd...>
 *
 * Behavior:
 *   - Exit 0: prints ONE line: `[PASS] <name> (<duration>)`
 *   - Non-zero: writes full combined stdout+stderr to `/tmp/fdbase-gate-<name>-<pid>.log`,
 *     prints `[FAIL] <name> (exit=<code>, <duration>) — full log: <path>`,
 *     and shows at most the last 25 non-empty lines (each <= 180 chars).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_TAIL_LINES = 25;
const DEFAULT_MAX_LINE_LEN = 180;

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function sanitizeGateName(name) {
  return String(name || 'gate')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'gate';
}

export function formatTailLines(
  rawOutput,
  { maxLines = DEFAULT_MAX_TAIL_LINES, maxLineLen = DEFAULT_MAX_LINE_LEN } = {},
) {
  const nonEmpty = rawOutput
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0);
  const tail = nonEmpty.slice(-maxLines);
  return tail.map((line) =>
    line.length > maxLineLen ? `${line.slice(0, maxLineLen - 1)}…` : line,
  );
}

export function parseArgs(argv) {
  const sepIndex = argv.indexOf('--');
  if (sepIndex === -1) {
    throw new Error('Usage: node tools/run-gate.mjs --name <step> -- <cmd...>');
  }
  const flagArgs = argv.slice(0, sepIndex);
  const cmdArgs = argv.slice(sepIndex + 1);
  if (cmdArgs.length === 0) {
    throw new Error('Missing command after "--".');
  }

  let name = '';
  for (let i = 0; i < flagArgs.length; i++) {
    if (flagArgs[i] === '--name') {
      name = flagArgs[i + 1] ?? '';
      i += 1;
    } else if (flagArgs[i].startsWith('--name=')) {
      name = flagArgs[i].slice('--name='.length);
    }
  }
  if (!name) {
    throw new Error('Missing required "--name <step>" argument.');
  }

  return { name, cmd: cmdArgs[0], args: cmdArgs.slice(1) };
}

export async function runGate({
  name,
  cmd,
  args = [],
  cwd = process.cwd(),
  logDir = '/tmp',
  maxTailLines = DEFAULT_MAX_TAIL_LINES,
  maxLineLen = DEFAULT_MAX_LINE_LEN,
} = {}) {
  const started = performance.now();
  const chunks = [];

  const exitCode = await new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      chunks.push(Buffer.from(`${err instanceof Error ? err.message : String(err)}\n`));
      finish(1);
      return;
    }

    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.stderr?.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (err) => {
      chunks.push(Buffer.from(`${err.message}\n`));
      finish(1);
    });
    child.on('close', (code, signal) => {
      if (typeof code === 'number') {
        finish(code);
      } else {
        chunks.push(Buffer.from(`Process terminated by signal ${signal}\n`));
        finish(1);
      }
    });
  });

  const duration = formatDuration(performance.now() - started);
  const output = Buffer.concat(chunks).toString('utf8');

  if (exitCode === 0) {
    return {
      exitCode: 0,
      summary: `[PASS] ${name} (${duration})`,
      tailLines: [],
      logPath: null,
    };
  }

  const safeName = sanitizeGateName(name);
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `fdbase-gate-${safeName}-${process.pid}.log`);
  fs.writeFileSync(logPath, output, 'utf8');

  const tailLines = formatTailLines(output, {
    maxLines: maxTailLines,
    maxLineLen,
  });

  return {
    exitCode,
    summary: `[FAIL] ${name} (exit=${exitCode}, ${duration}) — full log: ${logPath}`,
    tailLines,
    logPath,
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  const result = await runGate({
    name: parsed.name,
    cmd: parsed.cmd,
    args: parsed.args,
  });

  if (result.exitCode === 0) {
    console.log(result.summary);
    return;
  }

  console.error(result.summary);
  for (const line of result.tailLines) {
    console.error(line);
  }
  process.exit(result.exitCode);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
