#!/usr/bin/env node
/**
 * Prepare and trim official portable PostgreSQL 17 runtime for FDBase Desktop.
 *
 * Usage:
 *   node scripts/prepare-portable-pg.mjs [--arch arm64|x64] [--platform darwin|linux|win32]
 *        [--cache-dir <dir>] [--out <dir>] [--version 17.12.0] [--force]
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PG_VERSION = "17.12.0";
export const PG_RELEASE_BASE_URL = "https://github.com/theseus-rs/postgresql-binaries/releases/download";
export const KEPT_BINARIES = new Set(["postgres", "initdb", "pg_ctl", "pg_dump", "pg_restore", "pg_isready"]);

// Explicit lossless allowlist for macOS `lib/` (exact transitive `otool -L` closure of KEPT_BINARIES
// plus core PG17 runtime modules: plpgsql, dict_snowball, and UTF-8/ASCII/GB18030/GBK converters).
const DARWIN_KEPT_LIB_PREFIXES = [
  "libicudata.",
  "libicui18n.",
  "libicuuc.",
  "libcrypto.",
  "libssl.",
  "libxml2.",
  "libzstd.",
  "liblz4.",
  "libpq.",
];
const DARWIN_KEPT_LIB_EXACT = new Set([
  "plpgsql.dylib",
  "dict_snowball.dylib",
  "utf8_and_ascii.dylib",
  "utf8_and_iso8859_1.dylib",
  "utf8_and_gb18030.dylib",
  "utf8_and_gbk.dylib",
]);
const SHARE_REMOVALS = [
  "doc",
  "psqlrc.sample",
  "pg_service.conf.sample",
];

const TRIPLE_MAP = {
  "darwin:arm64": "aarch64-apple-darwin",
  "darwin:x64": "x86_64-apple-darwin",
  "linux:arm64": "aarch64-unknown-linux-gnu",
  "linux:x64": "x86_64-unknown-linux-gnu",
  "win32:x64": "x86_64-pc-windows-msvc",
  "win32:arm64": "x86_64-pc-windows-msvc",
};

export function resolvePgTriple(platform, arch) {
  const key = `${platform}:${arch}`;
  const triple = TRIPLE_MAP[key];
  if (!triple) {
    throw new Error(`Unsupported portable PG17 target: platform=${platform}, arch=${arch}`);
  }
  return triple;
}

export function parseCliArgs(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const desktopRoot = path.resolve(scriptDir, "..");
  const opts = {
    arch: process.arch,
    platform: process.platform,
    version: process.env.FDBASE_PG17_VERSION?.trim() || DEFAULT_PG_VERSION,
    cacheDir: process.env.FDBASE_PG17_CACHE_DIR?.trim() || path.join(desktopRoot, "build", ".pg17-cache"),
    outDir: path.join(desktopRoot, "build", "pg17"),
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arch" && argv[i + 1]) opts.arch = argv[++i];
    else if (arg === "--platform" && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i];
    else if (arg === "--cache-dir" && argv[i + 1]) opts.cacheDir = path.resolve(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === "--force") opts.force = true;
  }
  return opts;
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, destPath);
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function verifyArchiveSha256(archivePath, shaPath) {
  if (!fs.existsSync(shaPath)) {
    throw new Error(`Missing SHA-256 checksum file: ${shaPath}`);
  }
  const raw = fs.readFileSync(shaPath, "utf8").trim();
  const match = raw.match(/([0-9a-fA-F]{64})/);
  if (!match) {
    throw new Error(`Invalid SHA-256 checksum content in ${shaPath}`);
  }
  const expected = match[1].toLowerCase();
  const actual = computeFileSha256(archivePath).toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${path.basename(archivePath)}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

function rmIfExists(targetPath) {
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function isDarwinKeptLib(name) {
  if (DARWIN_KEPT_LIB_EXACT.has(name)) return true;
  return DARWIN_KEPT_LIB_PREFIXES.some((prefix) => name.startsWith(prefix)) && name.endsWith(".dylib");
}

function stripAndAdhocSignDarwinMachO(filePath) {
  const base = path.basename(filePath);
  if (base.startsWith("libicudata.")) return;
  try {
    fs.chmodSync(filePath, 0o755);
    execFileSync("strip", ["-x", filePath], { stdio: "pipe" });
    execFileSync("codesign", ["--force", "--sign", "-", filePath], { stdio: "pipe" });
  } catch {
    // Non-fatal if running cross-platform or on non-Mach-O files.
  }
}

export function trimPortablePgDir(pgRoot, platform) {
  const rootRemovals = ["include", "dependency-notices", "README.md"];
  for (const name of rootRemovals) {
    rmIfExists(path.join(pgRoot, name));
  }
  for (const entry of fs.readdirSync(pgRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== ".prepared.json") {
      rmIfExists(path.join(pgRoot, entry.name));
    }
  }

  const libDir = path.join(pgRoot, "lib");
  if (fs.existsSync(libDir)) {
    const isDarwin = platform === "darwin";
    for (const entry of fs.readdirSync(libDir, { withFileTypes: true })) {
      const n = entry.name;
      if (isDarwin) {
        if (!isDarwinKeptLib(n)) {
          rmIfExists(path.join(libDir, n));
        } else if (entry.isFile() && !entry.isSymbolicLink() && process.platform === "darwin") {
          stripAndAdhocSignDarwinMachO(path.join(libDir, n));
        }
        continue;
      }
      const shouldDrop =
        n.startsWith("libLLVM") ||
        n === "bitcode" ||
        n === "pgxs" ||
        n === "Python" ||
        n.startsWith("python") ||
        n.startsWith("libsqlite3") ||
        n.startsWith("libreadline") ||
        n.startsWith("libxslt") ||
        n.startsWith("libmpdec") ||
        n.startsWith("libecpg") ||
        n.startsWith("libpgtypes") ||
        n.startsWith("llvmjit") ||
        n.startsWith("plpython3") ||
        n.startsWith("jsonb_plpython3") ||
        n.endsWith(".a");
      if (shouldDrop) {
        rmIfExists(path.join(libDir, n));
      }
    }
  }

  const shareDir = path.join(pgRoot, "share");
  if (fs.existsSync(shareDir)) {
    for (const name of SHARE_REMOVALS) {
      rmIfExists(path.join(shareDir, name));
    }
    const extDir = path.join(shareDir, "extension");
    if (fs.existsSync(extDir)) {
      for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
        if (!entry.name.startsWith("plpgsql")) {
          rmIfExists(path.join(extDir, entry.name));
        }
      }
    }
  }

  const binDir = path.join(pgRoot, "bin");
  if (fs.existsSync(binDir)) {
    const isWin = platform === "win32";
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      const n = entry.name;
      if (isWin && n.toLowerCase().endsWith(".dll")) continue;
      const base = isWin && n.toLowerCase().endsWith(".exe") ? n.slice(0, -4) : n;
      if (!KEPT_BINARIES.has(base)) {
        rmIfExists(path.join(binDir, n));
      } else if (!isWin && entry.isFile()) {
        const binPath = path.join(binDir, n);
        fs.chmodSync(binPath, 0o755);
        if (platform === "darwin" && process.platform === "darwin") {
          stripAndAdhocSignDarwinMachO(binPath);
        }
      }
    }
  }
}

function findExtractedRoot(stagingDir) {
  if (fs.existsSync(path.join(stagingDir, "bin"))) {
    return stagingDir;
  }
  const children = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (children.length === 1) {
    const nested = path.join(stagingDir, children[0].name);
    if (fs.existsSync(path.join(nested, "bin"))) return nested;
  }
  throw new Error(`Extracted PG17 archive in ${stagingDir} does not contain a bin/ directory`);
}

export async function preparePortablePg(rawOpts) {
  const opts = {
    arch: rawOpts.arch || process.arch,
    platform: rawOpts.platform || process.platform,
    version: rawOpts.version || DEFAULT_PG_VERSION,
    cacheDir: rawOpts.cacheDir,
    outDir: rawOpts.outDir,
    force: Boolean(rawOpts.force),
  };
  const triple = resolvePgTriple(opts.platform, opts.arch);
  const markerPath = path.join(opts.outDir, ".prepared.json");
  const postgresBin = path.join(opts.outDir, "bin", opts.platform === "win32" ? "postgres.exe" : "postgres");

  if (!opts.force && fs.existsSync(markerPath) && fs.existsSync(postgresBin)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (
        marker.version === opts.version &&
        marker.arch === opts.arch &&
        marker.platform === opts.platform &&
        marker.triple === triple
      ) {
        return { skipped: true, outDir: opts.outDir, marker };
      }
    } catch {
      // Re-prepare if marker is corrupted.
    }
  }

  const archiveName = `postgresql-${opts.version}-${triple}.tar.gz`;
  const shaName = `${archiveName}.sha256`;
  const archivePath = path.join(opts.cacheDir, archiveName);
  const shaPath = path.join(opts.cacheDir, shaName);

  fs.mkdirSync(opts.cacheDir, { recursive: true });
  if (!fs.existsSync(archivePath)) {
    const archiveUrl = `${PG_RELEASE_BASE_URL}/${opts.version}/${archiveName}`;
    console.log(`prepare-portable-pg: downloading ${archiveUrl}`);
    await downloadFile(archiveUrl, archivePath);
  }
  if (!fs.existsSync(shaPath)) {
    const shaUrl = `${PG_RELEASE_BASE_URL}/${opts.version}/${shaName}`;
    console.log(`prepare-portable-pg: downloading ${shaUrl}`);
    await downloadFile(shaUrl, shaPath);
  }

  const sha256 = verifyArchiveSha256(archivePath, shaPath);

  const stagingDir = path.join(path.dirname(opts.outDir), `.pg17-stage-${process.pid}-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    execFileSync("tar", ["-xzf", archivePath, "-C", stagingDir], { stdio: "pipe" });
    const extractedRoot = findExtractedRoot(stagingDir);
    trimPortablePgDir(extractedRoot, opts.platform);

    const marker = {
      version: opts.version,
      arch: opts.arch,
      platform: opts.platform,
      triple,
      sha256,
      preparedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(extractedRoot, ".prepared.json"), `${JSON.stringify(marker, null, 2)}\n`, "utf8");

    fs.mkdirSync(path.dirname(opts.outDir), { recursive: true });
    rmIfExists(opts.outDir);
    fs.renameSync(extractedRoot, opts.outDir);
    return { skipped: false, outDir: opts.outDir, marker };
  } finally {
    rmIfExists(stagingDir);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  preparePortablePg(opts)
    .then((res) => {
      const action = res.skipped ? "up-to-date (skipped)" : "prepared";
      console.log(`prepare-portable-pg: ${action} -> ${res.outDir} (${res.marker.triple} v${res.marker.version})`);
    })
    .catch((err) => {
      console.error(`prepare-portable-pg: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
