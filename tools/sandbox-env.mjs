#!/usr/bin/env node
/**
 * Worktree sandbox environment isolator for fdbase multi-agent parallel development.
 *
 * - Main checkout (`.git` is a directory): returns default dev ports (:8080 / :5173) and `fdbase` DB.
 * - Linked worktree (`.git` is a file): deterministically assigns isolated server/web ports
 *   (:8100-8199 / :5200-5299), an isolated PG17 database (`fdbase_wt_<slug>_<hash>`), and an
 *   isolated data directory under `~/.fdbase-sandboxes/<slug>`.
 *
 * Usage:
 *   node tools/sandbox-env.mjs init  [--worktree <dir>] [--json]
 *   node tools/sandbox-env.mjs env   [--worktree <dir>] [--shell|--json]
 *   node tools/sandbox-env.mjs clean [--worktree <dir>] [--json]
 */

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_DB_URL = 'postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase';
const SANDBOX_META_FILE = 'sandbox.json';
const SERVER_PORT_BASE = 8100;
const WEB_PORT_BASE = 5200;
const PORT_SLOTS = 100;
const SAFE_WT_DB_RE = /^fdbase_wt_[a-z0-9_]{1,50}$/;

function sanitizeSlug(raw) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'wt';
}

export function isLinkedWorktree(worktreeDir) {
  const gitMarker = path.join(worktreeDir, '.git');
  try {
    return fs.statSync(gitMarker).isFile();
  } catch {
    return false;
  }
}

function replaceDbInUrl(baseUrl, dbName) {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Pure deterministic sandbox specification for a checkout directory.
 */
export function computeSandboxSpec(
  worktreeDir,
  {
    baseDbUrl = process.env.DEV_DATABASE_URL || DEFAULT_BASE_DB_URL,
    homeDir = os.homedir(),
    forceWorktree = null,
  } = {},
) {
  const resolvedDir = path.resolve(worktreeDir);
  const linked = forceWorktree !== null ? Boolean(forceWorktree) : isLinkedWorktree(resolvedDir);

  if (!linked) {
    const url = new URL(baseDbUrl);
    const dbName = url.pathname.replace(/^\//, '') || 'fdbase';
    return {
      mode: 'main',
      worktree: resolvedDir,
      slug: 'main',
      slot: null,
      server_port: 8080,
      web_port: 5173,
      bind_addr: '127.0.0.1:8080',
      api_target: 'http://127.0.0.1:8080',
      web_url: 'http://127.0.0.1:5173',
      db_name: dbName,
      database_url: baseDbUrl,
      data_dir: path.join(resolvedDir, 'data'),
    };
  }

  const folderName = path.basename(resolvedDir);
  const slug = sanitizeSlug(folderName);
  const digest = crypto.createHash('sha256').update(resolvedDir).digest();
  const slot = digest.readUInt16BE(0) % PORT_SLOTS;
  const hash4 = digest.subarray(2, 4).toString('hex');
  const slugSql = slug.replace(/-/g, '_').slice(0, 32).replace(/_+$/g, '') || 'wt';
  const dbName = `fdbase_wt_${slugSql}_${hash4}`;
  const serverPort = SERVER_PORT_BASE + slot;
  const webPort = WEB_PORT_BASE + slot;

  return {
    mode: 'worktree',
    worktree: resolvedDir,
    slug,
    slot,
    server_port: serverPort,
    web_port: webPort,
    bind_addr: `127.0.0.1:${serverPort}`,
    api_target: `http://127.0.0.1:${serverPort}`,
    web_url: `http://127.0.0.1:${webPort}`,
    db_name: dbName,
    database_url: replaceDbInUrl(baseDbUrl, dbName),
    data_dir: path.join(homeDir, '.fdbase-sandboxes', `${slug}-${hash4}`),
  };
}

export function formatShellExports(spec) {
  const vars = [
    ['FDBASE_SANDBOX_MODE', spec.mode],
    ['FDBASE_BIND_ADDR', spec.bind_addr],
    ['FDBASE_DATA_DIR', spec.data_dir],
    ['DATABASE_URL', spec.database_url],
    ['VITE_PORT', String(spec.web_port)],
    ['VITE_API_TARGET', spec.api_target],
  ];
  return vars.map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('\n');
}

function runDevPgSql(repoDir, sql) {
  const composeFile = path.join(repoDir, 'deploy', 'docker-compose.dev.yml');
  if (!fs.existsSync(composeFile)) {
    return { status: 'skipped', reason: 'no_compose_file' };
  }
  const proc = spawnSync(
    'docker',
    ['compose', '-f', composeFile, 'exec', '-T', 'postgres', 'psql', '-U', 'fdbase', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (proc.error) {
    return { status: 'skipped', reason: proc.error.message };
  }
  if (proc.status !== 0) {
    return { status: 'skipped', reason: (proc.stderr || proc.stdout || `exit ${proc.status}`).trim() };
  }
  return { status: 'ok' };
}

function ensureWorktreeDatabase(repoDir, dbName) {
  if (!SAFE_WT_DB_RE.test(dbName)) {
    return { status: 'refused', reason: `unsafe db name: ${dbName}` };
  }
  const check = runDevPgSql(repoDir, `SELECT 1 FROM pg_database WHERE datname = '${dbName}';`);
  if (check.status !== 'ok') {
    return check;
  }
  const create = runDevPgSql(repoDir, `CREATE DATABASE "${dbName}" OWNER fdbase;`);
  if (create.status === 'ok') {
    return { status: 'created', db_name: dbName };
  }
  if (String(create.reason || '').includes('already exists')) {
    return { status: 'exists', db_name: dbName };
  }
  return create;
}

function dropWorktreeDatabase(repoDir, dbName) {
  if (!SAFE_WT_DB_RE.test(dbName)) {
    return { status: 'refused', reason: `refusing to drop non-sandbox database: ${dbName}` };
  }
  runDevPgSql(
    repoDir,
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid();`,
  );
  return runDevPgSql(repoDir, `DROP DATABASE IF EXISTS "${dbName}";`);
}

function stopSandboxPort(repoDir, port) {
  const stopScript = path.join(repoDir, 'tools', 'stop-port.mjs');
  if (!fs.existsSync(stopScript)) return { port, status: 'skipped' };
  const proc = spawnSync(process.execPath, [stopScript, String(port)], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  return {
    port,
    status: proc.status === 0 ? 'ok' : 'warn',
    output: (proc.stdout || proc.stderr || '').trim(),
  };
}

export function initSandbox(worktreeDir, { skipDb = false, baseDbUrl, homeDir, forceWorktree = null } = {}) {
  const spec = computeSandboxSpec(worktreeDir, { baseDbUrl, homeDir, forceWorktree });
  if (spec.mode !== 'worktree') {
    return { ...spec, action: 'init', status: 'main_default' };
  }
  fs.mkdirSync(spec.data_dir, { recursive: true });
  const metaPath = path.join(spec.data_dir, SANDBOX_META_FILE);
  fs.writeFileSync(metaPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  const pg = skipDb ? { status: 'skipped', reason: 'skip_db' } : ensureWorktreeDatabase(spec.worktree, spec.db_name);
  return { ...spec, action: 'init', status: 'ready', meta_file: metaPath, pg };
}

export function cleanSandbox(worktreeDir, { skipDb = false, skipPorts = false, baseDbUrl, homeDir, forceWorktree = null } = {}) {
  let spec = computeSandboxSpec(worktreeDir, { baseDbUrl, homeDir, forceWorktree });
  const metaPath = path.join(spec.data_dir, SANDBOX_META_FILE);
  if (fs.existsSync(metaPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (saved && saved.mode === 'worktree') {
        spec = { ...spec, ...saved };
      }
    } catch {
      // Fall back to freshly computed deterministic spec when metadata file is malformed.
    }
  }
  if (spec.mode !== 'worktree') {
    return { ...spec, action: 'clean', status: 'skipped_main' };
  }
  const ports = skipPorts
    ? []
    : [stopSandboxPort(spec.worktree, spec.server_port), stopSandboxPort(spec.worktree, spec.web_port)];
  const pg = skipDb ? { status: 'skipped', reason: 'skip_db' } : dropWorktreeDatabase(spec.worktree, spec.db_name);
  if (spec.data_dir && spec.data_dir.includes('.fdbase-sandboxes') && fs.existsSync(spec.data_dir)) {
    fs.rmSync(spec.data_dir, { recursive: true, force: true });
  }
  const legacyMeta = path.join(path.resolve(worktreeDir), '.fdbase-sandbox.json');
  if (fs.existsSync(legacyMeta)) {
    fs.rmSync(legacyMeta, { force: true });
  }
  return { ...spec, action: 'clean', status: 'cleaned', ports, pg };
}

function parseArgs(argv) {
  const action = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'env';
  let worktree = process.cwd();
  let json = false;
  let shell = false;
  let skipDb = false;

  for (let i = argv[0] === action ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--worktree' && argv[i + 1]) {
      worktree = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--worktree=')) {
      worktree = arg.slice('--worktree='.length);
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--shell') {
      shell = true;
    } else if (arg === '--skip-db') {
      skipDb = true;
    }
  }

  return { action, worktree, json, shell, skipDb };
}

function main() {
  const { action, worktree, json, shell, skipDb } = parseArgs(process.argv.slice(2));
  if (action === 'init') {
    const res = initSandbox(worktree, { skipDb });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[sandbox:${res.status}] mode=${res.mode} server=:${res.server_port} web=:${res.web_port} db=${res.db_name}`);
    }
    return;
  }

  if (action === 'clean') {
    const res = cleanSandbox(worktree, { skipDb });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[sandbox:${res.status}] mode=${res.mode} server=:${res.server_port} web=:${res.web_port} db=${res.db_name}`);
    }
    return;
  }

  if (action === 'env') {
    const spec = computeSandboxSpec(worktree);
    if (json && !shell) {
      console.log(JSON.stringify(spec, null, 2));
    } else {
      console.log(formatShellExports(spec));
    }
    return;
  }

  console.error(`Unknown action: ${action}. Expected init, env, or clean.`);
  process.exit(1);
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
