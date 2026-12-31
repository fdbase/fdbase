#!/usr/bin/env node
/**
 * Synchronize workspace version across server/Cargo.toml ([workspace.package]) and apps/web/package.json.
 * Zero external dependencies — pure Node 22 ESM.
 *
 * Usage:
 *   node tools/bump-version.mjs --check [--root <dir>]
 *   node tools/bump-version.mjs <X.Y.Z | X.Y.Z-rc.N> [--dry-run] [--root <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

/**
 * Validates that a version string matches SemVer `X.Y.Z` or `X.Y.Z-rc.N`.
 * @param {string} version
 * @returns {boolean}
 */
export function isValidSemver(version) {
  return typeof version === 'string' && SEMVER_RE.test(version);
}

/**
 * Extracts the `version = "..."` value inside `[workspace.package]` of Cargo.toml.
 * @param {string} cargoToml
 * @returns {{ version: string, start: number, end: number }}
 */
function findWorkspacePackageVersion(cargoToml) {
  const lines = cargoToml.split(/\r?\n/);
  let inWorkspacePackage = false;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineLen = line.length;
    const nlLen = cargoToml.slice(offset + lineLen, offset + lineLen + 2) === '\r\n' ? 2 : 1;
    const code = line.split('#')[0].trim();

    const sectionMatch = /^\[([^\]]+)\]$/.exec(code);
    if (sectionMatch) {
      inWorkspacePackage = sectionMatch[1].trim() === 'workspace.package';
    } else if (inWorkspacePackage) {
      const verMatch = /^(\s*version\s*=\s*")([^"]+)(")/.exec(line);
      if (verMatch) {
        const start = offset + verMatch[1].length;
        const end = start + verMatch[2].length;
        return { version: verMatch[2], start, end };
      }
    }

    offset += lineLen + nlLen;
  }

  throw new Error('Could not find `version = "..."` inside `[workspace.package]` in server/Cargo.toml');
}

/**
 * Extracts `"version": "..."` from apps/web/package.json.
 * @param {string} pkgJsonText
 * @returns {{ version: string, start: number, end: number }}
 */
function findPackageJsonVersion(pkgJsonText) {
  const parsed = JSON.parse(pkgJsonText);
  if (typeof parsed?.version !== 'string') {
    throw new Error('Could not find string `"version"` field in apps/web/package.json');
  }
  const m = /^(\s*"version"\s*:\s*")([^"]+)(")/m.exec(pkgJsonText);
  if (!m) {
    throw new Error('Could not locate `"version"` line in apps/web/package.json');
  }
  const start = m.index + m[1].length;
  const end = start + m[2].length;
  return { version: m[2], start, end };
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Reads versions from server/Cargo.toml and apps/web/package.json.
 * @param {string} rootDir
 */
export function readVersions(rootDir = DEFAULT_ROOT) {
  const cargoPath = path.join(rootDir, 'server', 'Cargo.toml');
  const pkgPath = path.join(rootDir, 'apps', 'web', 'package.json');

  const cargoText = fs.readFileSync(cargoPath, 'utf8');
  const pkgText = fs.readFileSync(pkgPath, 'utf8');

  const cargo = findWorkspacePackageVersion(cargoText);
  const pkg = findPackageJsonVersion(pkgText);

  return {
    cargoPath,
    pkgPath,
    cargoText,
    pkgText,
    cargo,
    pkg,
  };
}

/**
 * Checks whether server/Cargo.toml and apps/web/package.json versions are valid and identical.
 * @param {string} rootDir
 * @returns {{ ok: boolean, version?: string, cargoVersion: string, webVersion: string, error?: string }}
 */
export function checkVersions(rootDir = DEFAULT_ROOT) {
  const { cargo, pkg } = readVersions(rootDir);
  if (!isValidSemver(cargo.version)) {
    return {
      ok: false,
      cargoVersion: cargo.version,
      webVersion: pkg.version,
      error: `Invalid SemVer in server/Cargo.toml [workspace.package]: "${cargo.version}". Fix: run \`node tools/bump-version.mjs <X.Y.Z>\`.`,
    };
  }
  if (!isValidSemver(pkg.version)) {
    return {
      ok: false,
      cargoVersion: cargo.version,
      webVersion: pkg.version,
      error: `Invalid SemVer in apps/web/package.json: "${pkg.version}". Fix: run \`node tools/bump-version.mjs <X.Y.Z>\`.`,
    };
  }
  if (cargo.version !== pkg.version) {
    return {
      ok: false,
      cargoVersion: cargo.version,
      webVersion: pkg.version,
      error: `Version mismatch: server/Cargo.toml has "${cargo.version}", apps/web/package.json has "${pkg.version}". Fix: run \`node tools/bump-version.mjs ${cargo.version}\` (or the intended target SemVer) to synchronize both files.`,
    };
  }
  return {
    ok: true,
    version: cargo.version,
    cargoVersion: cargo.version,
    webVersion: pkg.version,
  };
}

/**
 * Updates both Cargo.toml ([workspace.package]) and web/package.json to `targetVersion`.
 * @param {string} targetVersion
 * @param {{ rootDir?: string, dryRun?: boolean }} options
 */
export function bumpVersion(targetVersion, { rootDir = DEFAULT_ROOT, dryRun = false } = {}) {
  if (!isValidSemver(targetVersion)) {
    throw new Error(
      `Invalid SemVer target "${targetVersion}". Expected X.Y.Z or X.Y.Z-rc.N (e.g., 0.2.0 or 0.2.0-rc.1).`,
    );
  }

  const { cargoPath, pkgPath, cargoText, pkgText, cargo, pkg } = readVersions(rootDir);
  const nextCargoText =
    cargoText.slice(0, cargo.start) + targetVersion + cargoText.slice(cargo.end);
  const nextPkgText = pkgText.slice(0, pkg.start) + targetVersion + pkgText.slice(pkg.end);

  // Verify JSON stays valid before writing anything
  const parsedNextPkg = JSON.parse(nextPkgText);
  if (parsedNextPkg.version !== targetVersion) {
    throw new Error('Internal verification failed: updated apps/web/package.json version mismatch');
  }

  if (!dryRun) {
    writeFileAtomic(cargoPath, nextCargoText);
    writeFileAtomic(pkgPath, nextPkgText);
  }

  return {
    previousCargo: cargo.version,
    previousWeb: pkg.version,
    nextVersion: targetVersion,
    dryRun,
  };
}

function parseCliArgs(argv) {
  let check = false;
  let dryRun = false;
  let rootDir = DEFAULT_ROOT;
  let targetVersion = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--root') {
      rootDir = path.resolve(argv[i + 1] ?? '');
      i += 1;
    } else if (arg.startsWith('--root=')) {
      rootDir = path.resolve(arg.slice('--root='.length));
    } else if (!arg.startsWith('-') && targetVersion === null) {
      targetVersion = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { check, dryRun, rootDir, targetVersion };
}

function main() {
  try {
    const { check, dryRun, rootDir, targetVersion } = parseCliArgs(process.argv.slice(2));
    if (check) {
      const res = checkVersions(rootDir);
      if (!res.ok) {
        console.error(res.error);
        process.exit(1);
      }
      console.log(`version-check: ok (${res.version})`);
      return;
    }

    if (!targetVersion) {
      console.error(
        'Usage: node tools/bump-version.mjs --check [--root <dir>] | node tools/bump-version.mjs <X.Y.Z|X.Y.Z-rc.N> [--dry-run] [--root <dir>]',
      );
      process.exit(1);
    }

    const res = bumpVersion(targetVersion, { rootDir, dryRun });
    const prefix = res.dryRun ? '[dry-run] ' : '';
    console.log(
      `${prefix}server/Cargo.toml: ${res.previousCargo} -> ${res.nextVersion}\n${prefix}apps/web/package.json: ${res.previousWeb} -> ${res.nextVersion}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
