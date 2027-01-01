#!/usr/bin/env node
/**
 * Same-machine dual-version (base vs head) zero-tolerance pixel screenshot comparator.
 * Pure Node 22 ESM (zero external dependencies) using built-in `node:zlib` PNG decoding.
 *
 * Baseline PNGs MUST live outside Git (e.g., `/tmp/fdbase-shots-*`); any attempt to
 * write baselines inside the repository root is rejected.
 *
 * Usage:
 *   node tools/ui-screenshots/compare.mjs --base-dir <dir> --head-dir <dir> [--out-dir <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB or RGBA PNG buffer into raw RGBA pixels.
 */
export function decodePngRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`Truncated PNG chunk ${type}`);

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) throw new Error('Missing or invalid PNG IHDR');
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
  }

  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const raw = Buffer.alloc(height * stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inPos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = inflated[inPos++];
      const a = x >= channels ? raw[rowStart + x - channels] : 0;
      const b = y > 0 ? raw[rowStart - stride + x] : 0;
      const c = y > 0 && x >= channels ? raw[rowStart - stride + x - channels] : 0;
      let recon = byte;
      if (filter === 1) recon = (byte + a) & 0xff;
      else if (filter === 2) recon = (byte + b) & 0xff;
      else if (filter === 3) recon = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (byte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unsupported PNG filter ${filter}`);
      raw[rowStart + x] = recon;
    }
  }

  if (channels === 4) {
    return { width, height, rgba: raw };
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i];
    rgba[j + 1] = raw[i + 1];
    rgba[j + 2] = raw[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * Zero-tolerance pixel comparison between two PNG buffers.
 */
export function comparePngBuffers(baseBuf, headBuf) {
  if (baseBuf.equals(headBuf)) {
    const decoded = decodePngRgba(baseBuf);
    return {
      match: true,
      width: decoded.width,
      height: decoded.height,
      totalPixels: decoded.width * decoded.height,
      diffPixels: 0,
      reason: 'identical',
    };
  }

  const base = decodePngRgba(baseBuf);
  const head = decodePngRgba(headBuf);
  if (base.width !== head.width || base.height !== head.height) {
    return {
      match: false,
      width: head.width,
      height: head.height,
      totalPixels: Math.max(base.width * base.height, head.width * head.height),
      diffPixels: Math.max(base.width * base.height, head.width * head.height),
      reason: `dimension-mismatch (${base.width}x${base.height} vs ${head.width}x${head.height})`,
    };
  }

  let diffPixels = 0;
  const totalPixels = base.width * base.height;
  for (let i = 0; i < base.rgba.length; i += 4) {
    if (
      base.rgba[i] !== head.rgba[i] ||
      base.rgba[i + 1] !== head.rgba[i + 1] ||
      base.rgba[i + 2] !== head.rgba[i + 2] ||
      base.rgba[i + 3] !== head.rgba[i + 3]
    ) {
      diffPixels += 1;
    }
  }

  return {
    match: diffPixels === 0,
    width: base.width,
    height: base.height,
    totalPixels,
    diffPixels,
    reason: diffPixels === 0 ? 'identical-pixels' : `pixel-diff (${diffPixels}/${totalPixels})`,
  };
}

/**
 * Verifies that a screenshot directory is outside the Git repository root so
 * baseline PNGs are never committed into Git.
 */
export function assertOutsideRepo(dirPath, repoRoot = REPO_ROOT) {
  const resolvedDir = path.resolve(dirPath);
  const resolvedRoot = path.resolve(repoRoot);
  if (resolvedDir === resolvedRoot || resolvedDir.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(
      `Screenshot directory "${resolvedDir}" must be outside the Git repository ("${resolvedRoot}"). Store baselines in /tmp or CI cache.`,
    );
  }
}

/**
 * Compares all `.png` files between `baseDir` and `headDir` with 0-pixel tolerance.
 */
export function compareScreenshotDirs({ baseDir, headDir, outDir = null, allowInRepo = false } = {}) {
  if (!allowInRepo) {
    assertOutsideRepo(baseDir);
    assertOutsideRepo(headDir);
    if (outDir) assertOutsideRepo(outDir);
  }

  const listPngs = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((name) => name.toLowerCase().endsWith('.png'))
          .sort()
      : [];

  const baseFiles = listPngs(baseDir);
  const headFiles = listPngs(headDir);
  const allNames = [...new Set([...baseFiles, ...headFiles])].sort();

  const results = [];
  let changed = 0;

  for (const name of allNames) {
    const basePath = path.join(baseDir, name);
    const headPath = path.join(headDir, name);
    if (!fs.existsSync(basePath)) {
      changed += 1;
      results.push({ name, match: false, diffPixels: -1, reason: 'missing-in-base' });
      continue;
    }
    if (!fs.existsSync(headPath)) {
      changed += 1;
      results.push({ name, match: false, diffPixels: -1, reason: 'missing-in-head' });
      continue;
    }
    const cmp = comparePngBuffers(fs.readFileSync(basePath), fs.readFileSync(headPath));
    if (!cmp.match) changed += 1;
    results.push({ name, ...cmp });
  }

  const summary = {
    total: allNames.length,
    changed,
    unchanged: allNames.length - changed,
    results,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }

  return summary;
}

/**
 * Deterministic Playwright page stabilizer (disables non-scroll animations & waits 2 frames).
 */
export async function stabilizePageForScreenshot(page) {
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation-duration: 0s !important;
        animation-delay: 0s !important;
        transition-duration: 0s !important;
        transition-delay: 0s !important;
        caret-color: transparent !important;
      }
      body { -webkit-font-smoothing: antialiased; }
    `,
  });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

function main() {
  const argv = process.argv.slice(2);
  let baseDir = null;
  let headDir = null;
  let outDir = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base-dir') baseDir = argv[++i];
    else if (argv[i] === '--head-dir') headDir = argv[++i];
    else if (argv[i] === '--out-dir') outDir = argv[++i];
    else if (argv[i] === '--json') json = true;
  }

  if (!baseDir || !headDir) {
    console.error(
      'Usage: node tools/ui-screenshots/compare.mjs --base-dir <dir> --head-dir <dir> [--out-dir <dir>] [--json]',
    );
    process.exit(2);
  }

  const summary = compareScreenshotDirs({ baseDir, headDir, outDir });
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`ui-screenshots: ${summary.changed} changed (${summary.total} compared)`);
    for (const r of summary.results.filter((item) => !item.match)) {
      console.error(`  [DIFF] ${r.name}: ${r.reason}`);
    }
  }
  if (summary.changed > 0) process.exit(1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) main();
