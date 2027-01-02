#!/usr/bin/env node
/**
 * Synchronize workspace version across all 5 monorepo version files:
 *   1. server/Cargo.toml (`[workspace.package]` version)
 *   2. apps/web/package.json (`"version"`)
 *   3. apps/NSH/Cargo.toml (`[workspace.package]` version)
 *   4. apps/NSH/VERSION (plain trimmed version + newline)
 *   5. apps/NSH/nsh.json (`"version"`)
 *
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
 * Extracts the `version = "..."` value inside `[workspace.package]` of a Cargo.toml file.
 * @param {string} cargoToml
 * @param {string} relPath
 * @returns {{ version: string, start: number, end: number }}
 */
function findWorkspacePackageVersion(cargoToml, relPath) {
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

  throw new Error(`Could not find \`version = "..."\` inside \`[workspace.package]\` in ${relPath}`);
}

/**
 * Extracts top-level `"version": "..."` from a JSON manifest file (package.json or nsh.json).
 * @param {string} jsonText
 * @param {string} relPath
 * @returns {{ version: string, start: number, end: number }}
 */
function findJsonVersion(jsonText, relPath) {
  const parsed = JSON.parse(jsonText);
  if (typeof parsed?.version !== 'string') {
    throw new Error(`Could not find string \`"version"\` field in ${relPath}`);
  }

  const re = /^([ \t]*"version"\s*:\s*")([^"]+)(")/gm;
  let best = null;
  let m;
  while ((m = re.exec(jsonText)) !== null) {
    if (m[2] !== parsed.version) continue;
    const indentLen = m[1].indexOf('"');
    if (best === null || indentLen < best.indentLen) {
      const start = m.index + m[1].length;
      const end = start + m[2].length;
      best = { version: m[2], start, end, indentLen };
    }
  }

  if (!best) {
    throw new Error(`Could not locate \`"version"\` line in ${relPath}`);
  }
  return { version: best.version, start: best.start, end: best.end };
}

/**
 * Extracts trimmed version text from a plain VERSION file.
 * @param {string} versionText
 * @returns {{ version: string }}
 */
function findPlainVersion(versionText) {
  return { version: versionText.trim() };
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Reads versions from all 5 monorepo version files:
 *   server/Cargo.toml, apps/web/package.json, apps/NSH/Cargo.toml, apps/NSH/VERSION, apps/NSH/nsh.json.
 * @param {string} rootDir
 */
export function readVersions(rootDir = DEFAULT_ROOT) {
  const cargoPath = path.join(rootDir, 'server', 'Cargo.toml');
  const pkgPath = path.join(rootDir, 'apps', 'web', 'package.json');
  const nshCargoPath = path.join(rootDir, 'apps', 'NSH', 'Cargo.toml');
  const nshVersionPath = path.join(rootDir, 'apps', 'NSH', 'VERSION');
  const nshJsonPath = path.join(rootDir, 'apps', 'NSH', 'nsh.json');

  const cargoText = fs.readFileSync(cargoPath, 'utf8');
  const pkgText = fs.readFileSync(pkgPath, 'utf8');
  const nshCargoText = fs.readFileSync(nshCargoPath, 'utf8');
  const nshVersionText = fs.readFileSync(nshVersionPath, 'utf8');
  const nshJsonText = fs.readFileSync(nshJsonPath, 'utf8');

  const cargo = findWorkspacePackageVersion(cargoText, 'server/Cargo.toml');
  const pkg = findJsonVersion(pkgText, 'apps/web/package.json');
  const nshCargo = findWorkspacePackageVersion(nshCargoText, 'apps/NSH/Cargo.toml');
  const nshVersion = findPlainVersion(nshVersionText);
  const nshJson = findJsonVersion(nshJsonText, 'apps/NSH/nsh.json');

  const files = [
    { relPath: 'server/Cargo.toml', label: 'server/Cargo.toml [workspace.package]', filePath: cargoPath, kind: 'cargo', text: cargoText, loc: cargo },
    { relPath: 'apps/web/package.json', label: 'apps/web/package.json', filePath: pkgPath, kind: 'json', text: pkgText, loc: pkg },
    { relPath: 'apps/NSH/Cargo.toml', label: 'apps/NSH/Cargo.toml [workspace.package]', filePath: nshCargoPath, kind: 'cargo', text: nshCargoText, loc: nshCargo },
    { relPath: 'apps/NSH/VERSION', label: 'apps/NSH/VERSION', filePath: nshVersionPath, kind: 'plain', text: nshVersionText, loc: nshVersion },
    { relPath: 'apps/NSH/nsh.json', label: 'apps/NSH/nsh.json', filePath: nshJsonPath, kind: 'json', text: nshJsonText, loc: nshJson },
  ];

  return {
    cargoPath,
    pkgPath,
    nshCargoPath,
    nshVersionPath,
    nshJsonPath,
    cargoText,
    pkgText,
    nshCargoText,
    nshVersionText,
    nshJsonText,
    cargo,
    pkg,
    nshCargo,
    nshVersion,
    nshJson,
    files,
  };
}

/**
 * Checks whether all 5 monorepo version files contain valid and identical SemVer strings.
 * @param {string} rootDir
 */
export function checkVersions(rootDir = DEFAULT_ROOT) {
  const { cargo, pkg, nshCargo, nshVersion, nshJson, files } = readVersions(rootDir);
  const versions = Object.fromEntries(files.map((f) => [f.relPath, f.loc.version]));
  const base = {
    cargoVersion: cargo.version,
    webVersion: pkg.version,
    nshCargoVersion: nshCargo.version,
    nshVersionFile: nshVersion.version,
    nshJsonVersion: nshJson.version,
    versions,
  };

  for (const f of files) {
    if (!isValidSemver(f.loc.version)) {
      return {
        ok: false,
        ...base,
        error: `Invalid SemVer in ${f.label}: "${f.loc.version}". Fix: run \`node tools/bump-version.mjs <X.Y.Z>\`.`,
      };
    }
  }

  const uniqueVersions = new Set(files.map((f) => f.loc.version));
  if (uniqueVersions.size > 1) {
    const summary = files.map((f) => `${f.relPath}="${f.loc.version}"`).join(', ');
    return {
      ok: false,
      ...base,
      error: `Version mismatch across monorepo files: ${summary}. Fix: run \`node tools/bump-version.mjs ${cargo.version}\` (or the intended target SemVer) to synchronize all 5 files.`,
    };
  }

  return {
    ok: true,
    version: cargo.version,
    ...base,
  };
}

/**
 * Computes the next file text for a single version entry and validates it before writing.
 * @param {{ relPath: string, kind: string, text: string, loc: { version: string, start?: number, end?: number } }} entry
 * @param {string} targetVersion
 * @returns {string}
 */
function buildUpdatedContent(entry, targetVersion) {
  if (entry.kind === 'plain') {
    return `${targetVersion}\n`;
  }

  const nextText =
    entry.text.slice(0, entry.loc.start) + targetVersion + entry.text.slice(entry.loc.end);

  if (entry.kind === 'json') {
    const parsed = JSON.parse(nextText);
    if (parsed.version !== targetVersion) {
      throw new Error(`Internal verification failed: updated ${entry.relPath} version mismatch`);
    }
  } else if (entry.kind === 'cargo') {
    const reparsed = findWorkspacePackageVersion(nextText, entry.relPath);
    if (reparsed.version !== targetVersion) {
      throw new Error(`Internal verification failed: updated ${entry.relPath} version mismatch`);
    }
  }

  return nextText;
}

/**
 * Updates all 5 monorepo version files atomically to `targetVersion`.
 * @param {string} targetVersion
 * @param {{ rootDir?: string, dryRun?: boolean }} options
 */
export function bumpVersion(targetVersion, { rootDir = DEFAULT_ROOT, dryRun = false } = {}) {
  if (!isValidSemver(targetVersion)) {
    throw new Error(
      `Invalid SemVer target "${targetVersion}". Expected X.Y.Z or X.Y.Z-rc.N (e.g., 0.2.0 or 0.2.0-rc.1).`,
    );
  }

  const { cargo, pkg, nshCargo, nshVersion, nshJson, files } = readVersions(rootDir);

  // Build and validate all 5 updated contents before touching disk.
  const planned = files.map((entry) => ({
    entry,
    nextText: buildUpdatedContent(entry, targetVersion),
  }));

  if (!dryRun) {
    for (const { entry, nextText } of planned) {
      writeFileAtomic(entry.filePath, nextText);
    }
  }

  return {
    previousCargo: cargo.version,
    previousWeb: pkg.version,
    previousNshCargo: nshCargo.version,
    previousNshVersion: nshVersion.version,
    previousNshJson: nshJson.version,
    previous: Object.fromEntries(files.map((f) => [f.relPath, f.loc.version])),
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
      console.log(`version-check: ok (${res.version}; 5 files synced)`);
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
    const lines = Object.entries(res.previous).map(
      ([relPath, prev]) => `${prefix}${relPath}: ${prev} -> ${res.nextVersion}`,
    );
    console.log(lines.join('\n'));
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
