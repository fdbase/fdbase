import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  assertOutsideRepo,
  comparePngBuffers,
  compareScreenshotDirs,
} from './compare.mjs';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeSolidPng(width, height, rgba, mutatePixel = null) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowOff + 1 + x * 4;
      const color = mutatePixel && x === mutatePixel.x && y === mutatePixel.y ? mutatePixel.rgba : rgba;
      raw[p] = color[0];
      raw[p + 1] = color[1];
      raw[p + 2] = color[2];
      raw[p + 3] = color[3];
    }
  }

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('zero-tolerance PNG comparison reports 0 changed for identical images and catches 1-pixel diff', () => {
  const imgA = encodeSolidPng(4, 4, [26, 28, 31, 255]);
  const imgB = encodeSolidPng(4, 4, [26, 28, 31, 255]);
  const imgDiff = encodeSolidPng(4, 4, [26, 28, 31, 255], { x: 2, y: 1, rgba: [27, 28, 31, 255] });
  const imgWide = encodeSolidPng(5, 4, [26, 28, 31, 255]);

  const same = comparePngBuffers(imgA, imgB);
  assert.equal(same.match, true);
  assert.equal(same.diffPixels, 0);

  const onePx = comparePngBuffers(imgA, imgDiff);
  assert.equal(onePx.match, false);
  assert.equal(onePx.diffPixels, 1);

  const dim = comparePngBuffers(imgA, imgWide);
  assert.equal(dim.match, false);
  assert.match(dim.reason, /dimension-mismatch/);
});

test('compareScreenshotDirs outputs 0 changed on identical dirs and rejects in-repo baseline dirs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-shots-test-'));
  const baseDir = path.join(tmpRoot, 'base');
  const headDir = path.join(tmpRoot, 'head');
  const outDir = path.join(tmpRoot, 'out');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(headDir, { recursive: true });

  try {
    const png = encodeSolidPng(4, 4, [240, 160, 48, 255]);
    fs.writeFileSync(path.join(baseDir, 'story-light.png'), png);
    fs.writeFileSync(path.join(headDir, 'story-light.png'), png);

    const ok = compareScreenshotDirs({ baseDir, headDir, outDir });
    assert.equal(ok.total, 1);
    assert.equal(ok.changed, 0);
    assert.ok(fs.existsSync(path.join(outDir, 'report.json')));

    // Reject storing baseline screenshots inside repository tree
    assert.throws(() => assertOutsideRepo(path.join(process.cwd(), 'tools/ui-screenshots/baselines')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
