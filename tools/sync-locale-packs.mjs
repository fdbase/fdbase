#!/usr/bin/env node
/**
 * Deterministic i18n locale pack synchronizer and parity gate (`locale-packs-parity`).
 *
 * Keeps the TypeScript source-of-truth catalogs (`apps/NSH/src/lib/i18n/locales/{zh-CN,en}.ts`)
 * strictly in sync with:
 *   1. `plugins/locales/{zh-CN,en}.json` (embedded by `fdbase-nshm` & distributed via registry)
 *   2. `plugins/registry/entries/locales/locale-{zh-cn,en}.json` (`sha256` & `sizeBytes`)
 *   3. `apps/NSH/src/lib/i18n/packs.ts` (`OFFICIAL_LOCALE_CATALOG` `sha256` & `sizeBytes`)
 *
 * Zero third-party dependencies (Node 22+ stdlib only).
 * Usage:
 *   node tools/sync-locale-packs.mjs           # sync JSON packs + checksums
 *   node tools/sync-locale-packs.mjs --check   # verify parity only (exit 1 on drift)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const TARGETS = [
  {
    localeId: 'zh-CN',
    exportName: 'zhCN',
    tsRelPath: 'apps/NSH/src/lib/i18n/locales/zh-CN.ts',
    jsonRelPath: 'plugins/locales/zh-CN.json',
    registryRelPath: 'plugins/registry/entries/locales/locale-zh-cn.json',
  },
  {
    localeId: 'en',
    exportName: 'en',
    tsRelPath: 'apps/NSH/src/lib/i18n/locales/en.ts',
    jsonRelPath: 'plugins/locales/en.json',
    registryRelPath: 'plugins/registry/entries/locales/locale-en.json',
  },
];

const PACKS_TS_REL_PATH = 'apps/NSH/src/lib/i18n/packs.ts';

function resolveTsFile(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Cannot resolve locale module "${specifier}" from ${fromFile}`);
}

/**
 * Evaluates a pure static TS locale catalog module (and its relative imports)
 * inside an isolated null-prototype VM sandbox with zero host access.
 */
function loadTsLocaleModule(filePath, cache = new Map()) {
  const abs = path.resolve(filePath);
  if (cache.has(abs)) return cache.get(abs);

  const src = fs.readFileSync(abs, 'utf8');
  const sandbox = Object.create(null);
  const exportsObj = Object.create(null);
  sandbox.__exports = exportsObj;

  // Strip type-only imports and extract value imports
  const importRe =
    /^\s*import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["'];?\s*$/gm;
  let transformed = src.replace(importRe, (full, bindings, spec) => {
    if (/^\s*import\s+type\b/.test(full)) return '';
    const depPath = resolveTsFile(abs, spec);
    const depExports = loadTsLocaleModule(depPath, cache);
    for (const rawItem of bindings.split(',')) {
      const item = rawItem.trim();
      if (!item || item.startsWith('type ')) continue;
      const parts = item.split(/\s+as\s+/);
      const orig = parts[0].trim();
      const local = (parts[1] ?? orig).trim();
      if (!(orig in depExports)) {
        throw new Error(`Missing export "${orig}" in ${depPath} (imported by ${abs})`);
      }
      sandbox[local] = depExports[orig];
    }
    return '';
  });

  // Strip TS type aliases, interfaces, export-const type annotations, and `as const`
  transformed = transformed
    .replace(/^\s*export\s+type\s+[^\n]+$/gm, '')
    .replace(/^\s*type\s+[^\n]+$/gm, '')
    .replace(
      /export\s+const\s+(\w+)\s*(?::[^=]+)?=\s*/g,
      'const $1 = __exports.$1 = ',
    )
    .replace(/\}\s+as\s+const\s*;/g, '};');

  vm.runInNewContext(transformed, sandbox, { filename: abs, timeout: 1000 });
  cache.set(abs, exportsObj);
  return exportsObj;
}

export function loadCanonicalLocaleCatalog(rootDir, target) {
  const tsPath = path.join(rootDir, target.tsRelPath);
  const mod = loadTsLocaleModule(tsPath);
  const catalog = mod[target.exportName];
  if (!catalog || typeof catalog !== 'object') {
    throw new Error(`Export "${target.exportName}" not found in ${target.tsRelPath}`);
  }
  return catalog;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function renderSyncedPackJson(existingPack, messages) {
  const nextPack = { ...existingPack, messages: { ...messages } };
  return `${JSON.stringify(nextPack, null, 2)}\n`;
}

function readPacksTsChecksum(packsSrc, localeId) {
  const blockRe = new RegExp(
    `id:\\s*"${localeId}"[\\s\\S]*?sha256:\\s*"([0-9a-f]{64})"[\\s\\S]*?sizeBytes:\\s*(\\d+)`,
  );
  const m = packsSrc.match(blockRe);
  if (!m) return null;
  return { sha256: m[1], sizeBytes: Number(m[2]) };
}

function updatePacksTsChecksum(packsSrc, localeId, sha256, sizeBytes) {
  const blockRe = new RegExp(
    `(id:\\s*"${localeId}"[\\s\\S]*?sha256:\\s*")([0-9a-f]{64})("[\\s\\S]*?sizeBytes:\\s*)(\\d+)`,
  );
  if (!blockRe.test(packsSrc)) {
    throw new Error(`Could not locate OFFICIAL_LOCALE_CATALOG entry for "${localeId}" in ${PACKS_TS_REL_PATH}`);
  }
  return packsSrc.replace(blockRe, `$1${sha256}$3${sizeBytes}`);
}

/**
 * Checks TS <-> JSON locale pack parity & checksum alignment.
 * Returns repo-lint compatible findings array.
 */
export function checkLocalePacksParity({ rootDir = process.cwd() } = {}) {
  const findings = [];
  const packsTsPath = path.join(rootDir, PACKS_TS_REL_PATH);
  if (!fs.existsSync(packsTsPath)) return findings;
  const packsSrc = fs.readFileSync(packsTsPath, 'utf8');
  const fixHint =
    'Fix: run `node tools/sync-locale-packs.mjs` to sync plugins/locales/{zh-CN,en}.json and checksums.';

  for (const target of TARGETS) {
    const tsPath = path.join(rootDir, target.tsRelPath);
    const jsonPath = path.join(rootDir, target.jsonRelPath);
    const regPath = path.join(rootDir, target.registryRelPath);
    if (!fs.existsSync(tsPath) || !fs.existsSync(jsonPath)) continue;

    let canonical;
    try {
      canonical = loadCanonicalLocaleCatalog(rootDir, target);
    } catch (err) {
      findings.push({
        rule: 'locale-packs-parity',
        file: target.tsRelPath,
        line: 1,
        message: `Failed to parse canonical locale catalog: ${err.message}`,
      });
      continue;
    }

    const rawJsonBuf = fs.readFileSync(jsonPath);
    const packObj = JSON.parse(rawJsonBuf.toString('utf8'));
    const packMessages = packObj.messages ?? {};

    const tsKeys = Object.keys(canonical);
    const packKeys = Object.keys(packMessages);
    const missingInPack = tsKeys.filter((k) => !(k in packMessages));
    const extraInPack = packKeys.filter((k) => !(k in canonical));
    const mismatchedVals = tsKeys.filter(
      (k) => k in packMessages && packMessages[k] !== canonical[k],
    );

    if (missingInPack.length > 0 || extraInPack.length > 0 || mismatchedVals.length > 0) {
      const details = [];
      if (missingInPack.length > 0) {
        details.push(
          `${missingInPack.length} missing key(s) (e.g. ${missingInPack.slice(0, 3).join(', ')})`,
        );
      }
      if (extraInPack.length > 0) {
        details.push(
          `${extraInPack.length} stale key(s) (e.g. ${extraInPack.slice(0, 3).join(', ')})`,
        );
      }
      if (mismatchedVals.length > 0) {
        details.push(
          `${mismatchedVals.length} value mismatch(es) (e.g. ${mismatchedVals.slice(0, 3).join(', ')})`,
        );
      }
      findings.push({
        rule: 'locale-packs-parity',
        file: target.jsonRelPath,
        line: 1,
        message: `Locale pack "${target.localeId}" drifted from ${target.tsRelPath}: ${details.join('; ')}. ${fixHint}`,
      });
    }

    const actualSha = sha256Hex(rawJsonBuf);
    const actualSize = rawJsonBuf.byteLength;

    if (fs.existsSync(regPath)) {
      const regObj = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      const locArt = regObj?.artifacts?.localeJson;
      if (!locArt || locArt.sha256 !== actualSha || locArt.sizeBytes !== actualSize) {
        findings.push({
          rule: 'locale-packs-parity',
          file: target.registryRelPath,
          line: 1,
          message: `Registry checksum/size for "${target.localeId}" does not match ${target.jsonRelPath}. ${fixHint}`,
        });
      }
    }

    const packsMeta = readPacksTsChecksum(packsSrc, target.localeId);
    if (!packsMeta || packsMeta.sha256 !== actualSha || packsMeta.sizeBytes !== actualSize) {
      findings.push({
        rule: 'locale-packs-parity',
        file: PACKS_TS_REL_PATH,
        line: 1,
        message: `OFFICIAL_LOCALE_CATALOG checksum/size for "${target.localeId}" does not match ${target.jsonRelPath}. ${fixHint}`,
      });
    }
  }

  return findings;
}

export function syncLocalePacks({ rootDir = process.cwd() } = {}) {
  const packsTsPath = path.join(rootDir, PACKS_TS_REL_PATH);
  let packsSrc = fs.readFileSync(packsTsPath, 'utf8');
  const results = [];

  for (const target of TARGETS) {
    const canonical = loadCanonicalLocaleCatalog(rootDir, target);
    const jsonPath = path.join(rootDir, target.jsonRelPath);
    const existingPack = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const nextJsonStr = renderSyncedPackJson(existingPack, canonical);
    const nextBuf = Buffer.from(nextJsonStr, 'utf8');
    fs.writeFileSync(jsonPath, nextBuf);

    const nextSha = sha256Hex(nextBuf);
    const nextSize = nextBuf.byteLength;

    const regPath = path.join(rootDir, target.registryRelPath);
    if (fs.existsSync(regPath)) {
      const regObj = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (regObj?.artifacts?.localeJson) {
        regObj.artifacts.localeJson.sha256 = nextSha;
        regObj.artifacts.localeJson.sizeBytes = nextSize;
        fs.writeFileSync(regPath, `${JSON.stringify(regObj, null, 2)}\n`);
      }
    }

    packsSrc = updatePacksTsChecksum(packsSrc, target.localeId, nextSha, nextSize);
    results.push({
      localeId: target.localeId,
      keys: Object.keys(canonical).length,
      sha256: nextSha,
      sizeBytes: nextSize,
    });
  }

  fs.writeFileSync(packsTsPath, packsSrc);
  return results;
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const rootDir = process.cwd();
  if (checkOnly) {
    const findings = checkLocalePacksParity({ rootDir });
    if (findings.length === 0) {
      console.log('sync-locale-packs: ok');
      return;
    }
    for (const f of findings) {
      console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
    }
    process.exit(1);
  }
  const results = syncLocalePacks({ rootDir });
  for (const r of results) {
    console.log(
      `synced ${r.localeId}: ${r.keys} keys, ${r.sizeBytes} bytes, sha256=${r.sha256.slice(0, 12)}...`,
    );
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
