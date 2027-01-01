#!/usr/bin/env node
/**
 * Geometric anti-overflow & overlap audit gate for fdbase.
 * Inspired by Codync's `text-fit.ts` visual geometry gate.
 *
 * Loads Playwright Chromium from `apps/web/node_modules/@playwright/test` without
 * modifying `apps/web/package.json` or `apps/web/src/**`.
 *
 * Usage:
 *   node tools/text-fit.mjs --url <target-url>
 *   node tools/text-fit.mjs --self-hosted [--stress]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const LOOPBACK_HOST = '127.0.0.1';

export const DEFAULT_VIEWPORTS = Object.freeze([
  { name: '1280x800', width: 1280, height: 800 },
  { name: '1024x768', width: 1024, height: 768 },
]);

export const NARROW_VIEWPORTS = Object.freeze([
  { name: '688x720', width: 688, height: 720 },
  { name: '768x768', width: 768, height: 768 },
]);

export const DEFAULT_THEMES = Object.freeze(['light', 'dark']);

export const DEFAULT_SCALES = Object.freeze([1.0, 1.3]);

export const STRESS_PHRASE =
  '超长中英混合压力测试词条_UltraLongMixedCJKAndEnglishStressTestIdentifier_2026_OverflowVerification';

/**
 * Loads shared golden UI fixtures (`long-words.json` and `bare-links.json`)
 * from `docs/contracts/fixtures/` and builds the combined stress corpus.
 */
export function loadGoldenFixtures(rootDir = REPO_ROOT) {
  const fixturesDir = path.join(rootDir, 'docs', 'contracts', 'fixtures');
  const longWords = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, 'long-words.json'), 'utf8'),
  );
  const bareLinks = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, 'bare-links.json'), 'utf8'),
  );
  const fieldValues = Object.values(longWords.fields ?? {}).filter(
    (v) => typeof v === 'string' && v.length > 0,
  );
  const linkSamples = (bareLinks.cases ?? [])
    .flatMap((c) => (Array.isArray(c.expectedUrls) ? c.expectedUrls : []))
    .filter((v) => typeof v === 'string' && v.length > 0);
  const stressCorpus = [...new Set([STRESS_PHRASE, ...fieldValues, ...linkSamples])];
  return { longWords, bareLinks, stressCorpus };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

let cachedPlaywright = null;

/**
 * Dynamically loads `@playwright/test` from `apps/web/node_modules/@playwright/test`.
 */
export async function loadPlaywright() {
  if (cachedPlaywright) return cachedPlaywright;
  const esmPath = path.join(
    REPO_ROOT,
    'apps',
    'web',
    'node_modules',
    '@playwright',
    'test',
    'index.mjs',
  );
  if (!fs.existsSync(esmPath)) {
    throw new Error(
      `Playwright not found at ${esmPath}. Ensure apps/web/node_modules/@playwright/test is installed.`,
    );
  }
  cachedPlaywright = await import(pathToFileURL(esmPath).href);
  return cachedPlaywright;
}

function findCachedChromiumExecutable() {
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
      : path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean);

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^chromium_headless_shell-\d+$/.test(d.name))
      .map((d) => ({
        name: d.name,
        rev: Number(d.name.split('-')[1] || 0),
      }))
      .sort((a, b) => b.rev - a.rev);

    for (const dir of dirs) {
      const base = path.join(root, dir.name);
      for (const sub of fs.readdirSync(base, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const bin = path.join(
          base,
          sub.name,
          process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell',
        );
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

/**
 * Launches headless Chromium via the repo's local `@playwright/test`.
 * Falls back to cached Playwright headless shell when Playwright version drifts
 * ahead of the local cache, and to `--single-process` under macOS sandbox limits.
 */
export async function launchChromium(options = {}) {
  const { chromium } = await loadPlaywright();
  const baseArgs = Array.isArray(options.args) ? options.args : [];
  const tryLaunch = async (extra = {}) => {
    const args = [...baseArgs, ...(extra.args ?? [])];
    try {
      return await chromium.launch({
        headless: true,
        ...options,
        ...extra,
        args,
      });
    } catch (err) {
      const msg = String(err?.message || err);
      if (
        !args.includes('--single-process') &&
        /MachPortRendezvous|Permission denied|Target page, context or browser has been closed/i.test(
          msg,
        )
      ) {
        return chromium.launch({
          headless: true,
          ...options,
          ...extra,
          args: ['--no-sandbox', '--single-process', '--disable-gpu', ...args],
        });
      }
      throw err;
    }
  };

  try {
    return await tryLaunch();
  } catch (err) {
    const msg = String(err?.message || err);
    if (!options.executablePath && /Executable doesn't exist/i.test(msg)) {
      const fallbackBin = findCachedChromiumExecutable();
      if (fallbackBin) {
        return tryLaunch({ executablePath: fallbackBin });
      }
    }
    throw err;
  }
}

/**
 * Pure geometric overlap checker for same-layer visible interactive controls.
 *
 * Each rect item has:
 *   { id?, selector, label?, left, right, top, bottom, parentIds?: string[] }
 *
 * Flags any pair of non-nested controls whose bounding box intersection has
 * BOTH width > tolerancePx AND height > tolerancePx.
 *
 * @param {Array<{id?: string|number, selector: string, label?: string, left: number, right: number, top: number, bottom: number, parentIds?: Array<string|number>}>} rects
 * @param {number} [tolerancePx=2]
 * @returns {Array<{a: object, b: object, overlapWidth: number, overlapHeight: number}>}
 */
export function checkOverlap(rects, tolerancePx = 2) {
  if (!Array.isArray(rects) || rects.length < 2) return [];

  const normalized = rects
    .map((r, index) => ({
      ...r,
      _id: r.id ?? index,
      _parents: new Set(r.parentIds ?? []),
    }))
    .filter(
      (r) =>
        Number.isFinite(r.left) &&
        Number.isFinite(r.right) &&
        Number.isFinite(r.top) &&
        Number.isFinite(r.bottom) &&
        r.right > r.left &&
        r.bottom > r.top,
    );

  // Sort by top edge so we can sweep-line terminate early.
  normalized.sort((a, b) => a.top - b.top || a.left - b.left);

  const overlaps = [];
  for (let i = 0; i < normalized.length; i++) {
    const a = normalized[i];
    for (let j = i + 1; j < normalized.length; j++) {
      const b = normalized[j];
      if (b.top >= a.bottom - tolerancePx) break;

      // Exclude nested ancestor/descendant relationships.
      if (a._parents.has(b._id) || b._parents.has(a._id)) continue;

      const overlapWidth = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapHeight = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

      if (overlapWidth > tolerancePx && overlapHeight > tolerancePx) {
        overlaps.push({
          a,
          b,
          overlapWidth: Number(overlapWidth.toFixed(1)),
          overlapHeight: Number(overlapHeight.toFixed(1)),
        });
      }
    }
  }

  return overlaps;
}

/**
 * Applies theme (`data-theme`) and font-size scaling (`1.0` / `1.3`) to a page.
 * Supports both CSS custom property `--scale` (fdbase theme.css) and
 * standard root `font-size` percentage scaling.
 */
export async function applyThemeAndScale(
  page,
  { theme = 'light', scale = 1.0, injectStress = false, stressCorpus = null } = {},
) {
  let effectiveCorpus = stressCorpus;
  if (injectStress && (!Array.isArray(effectiveCorpus) || effectiveCorpus.length === 0)) {
    try {
      effectiveCorpus = loadGoldenFixtures().stressCorpus;
    } catch {
      effectiveCorpus = [STRESS_PHRASE];
    }
  }
  await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light' });
  await page.evaluate(
    ({ nextTheme, nextScale, shouldInjectStress, stressPhrase, corpus }) => {
      document.documentElement.setAttribute('data-theme', nextTheme);

      const styleId = '__text_fit_scale_style__';
      let styleEl = document.getElementById(styleId);
      if (Math.abs(nextScale - 1) > 0.001) {
        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.id = styleId;
          document.head.appendChild(styleEl);
        }
        const pct = Math.round(nextScale * 100);
        styleEl.textContent = `
          :root, html, html[data-theme="light"], html[data-theme="dark"] {
            --scale: ${nextScale} !important;
            font-size: ${pct}% !important;
          }
        `;
      } else if (styleEl) {
        styleEl.remove();
      }

      const stressAttr = 'data-text-fit-orig';
      if (shouldInjectStress) {
        // Inject golden stress tokens into elements explicitly marked with
        // [data-text-fit-stress], or fall back to the first visible heading
        // if none are marked (restoring cleanly when disabled).
        let targets = [...document.querySelectorAll('[data-text-fit-stress]')];
        if (targets.length === 0) {
          const fallback = document.querySelector(
            'h1, h2, .window-bar-title, .setup-title, .login-title',
          );
          if (fallback) targets = [fallback];
        }
        const phrases = Array.isArray(corpus) && corpus.length > 0 ? corpus : [stressPhrase];
        targets.forEach((el, idx) => {
          if (!el.hasAttribute(stressAttr)) {
            el.setAttribute(stressAttr, el.textContent ?? '');
          }
          el.textContent = phrases[idx % phrases.length];
        });
      } else {
        for (const el of document.querySelectorAll(`[${stressAttr}]`)) {
          el.textContent = el.getAttribute(stressAttr) ?? '';
          el.removeAttribute(stressAttr);
        }
      }
    },
    {
      nextTheme: theme,
      nextScale: scale,
      shouldInjectStress: injectStress,
      stressPhrase: STRESS_PHRASE,
      corpus: effectiveCorpus ?? [STRESS_PHRASE],
    },
  );

  // Let layout & fonts settle for two animation frames.
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
}

/**
 * Audits geometric integrity of the current page in Playwright:
 *   1. `horizontal-overflow`: documentElement.scrollWidth <= window.innerWidth + 1
 *   2. `control-overlap`: visible <button>, [role="tab"], [role="switch"]
 *      bounding boxes must not intersect by > 2px in both axes (excluding nested
 *      parent/child pairs and distinct floating overlay layers).
 *   3. `text-clipped`: non-ellipsis, non-scrollable buttons, nav items, and
 *      headings must satisfy scrollWidth <= clientWidth + 2 and
 *      scrollHeight <= clientHeight + 2.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} [contextLabel='']
 * @param {{ overlapTolerancePx?: number, overflowTolerancePx?: number, clipTolerancePx?: number }} [options]
 * @returns {Promise<{ context: string, violations: Array<{rule: string, selector: string, detail: string, context: string}>, stats: { controlsChecked: number, textNodesChecked: number } }>}
 */
export async function auditPageGeometry(page, contextLabel = '', options = {}) {
  const overlapTolerancePx = options.overlapTolerancePx ?? 2;
  const overflowTolerancePx = options.overflowTolerancePx ?? 1;
  const clipTolerancePx = options.clipTolerancePx ?? 2;

  const measured = await page.evaluate(
    ({ overflowTol, clipTol }) => {
      const describeEl = (el) => {
        if (!el || !(el instanceof Element)) return '<unknown>';
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const classes =
          typeof el.className === 'string'
            ? el.className
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .slice(0, 2)
                .map((c) => `.${c}`)
                .join('')
            : '';
        const aria = el.getAttribute('aria-label');
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24);
        const hint = aria
          ? `[aria-label="${aria.slice(0, 24)}"]`
          : text
            ? `("${text}")`
            : '';
        return `${tag}${id}${classes}${hint}`;
      };

      const isVisible = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const style = getComputedStyle(el);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          parseFloat(style.opacity) === 0
        ) {
          return false;
        }
        if (typeof el.checkVisibility === 'function') {
          if (
            !el.checkVisibility({
              opacityProperty: true,
              visibilityProperty: true,
              contentVisibilityAuto: true,
            })
          ) {
            return false;
          }
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0.5 || rect.height <= 0.5) return false;
        // Skip screen-reader-only 1x1 clipped boxes.
        if (rect.width <= 1.5 && rect.height <= 1.5 && style.overflow !== 'visible') {
          return false;
        }
        return true;
      };

      const isScrollableAxis = (style, axis) => {
        const val = axis === 'x' ? style.overflowX : style.overflowY;
        return val === 'auto' || val === 'scroll';
      };

      const isClippedByAncestor = (el) => {
        const rect = el.getBoundingClientRect();
        let cur = el.parentElement;
        while (cur && cur !== document.documentElement) {
          const st = getComputedStyle(cur);
          if (st.overflowX !== 'visible' || st.overflowY !== 'visible') {
            const pRect = cur.getBoundingClientRect();
            const interW = Math.min(rect.right, pRect.right) - Math.max(rect.left, pRect.left);
            const interH = Math.min(rect.bottom, pRect.bottom) - Math.max(rect.top, pRect.top);
            if (interW <= 0.5 || interH <= 0.5) return true;
          }
          cur = cur.parentElement;
        }
        return false;
      };

      const hasEllipsisOrClamp = (el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const st = getComputedStyle(cur);
          if (st.textOverflow === 'ellipsis') return true;
          const clamp = st.getPropertyValue('-webkit-line-clamp');
          if (clamp && clamp !== 'none' && clamp !== '0') return true;
          if (cur.classList.contains('truncate') || cur.classList.contains('line-clamp')) {
            return true;
          }
          // Only walk up through inline/text wrapper spans inside a control.
          if (cur !== el && !['SPAN', 'P', 'DIV'].includes(cur.tagName)) break;
          cur = cur.parentElement;
        }
        // Also check direct text-holding children (e.g., <button><span class="truncate">...</span></button>)
        for (const child of el.children) {
          const cst = getComputedStyle(child);
          if (cst.textOverflow === 'ellipsis') return true;
          const cClamp = cst.getPropertyValue('-webkit-line-clamp');
          if (cClamp && cClamp !== 'none' && cClamp !== '0') return true;
          if (child.classList.contains('truncate') || child.classList.contains('line-clamp')) {
            return true;
          }
        }
        return false;
      };

      const getOverlayLayerId = (el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const st = getComputedStyle(cur);
          const role = cur.getAttribute('role');
          if (
            role === 'dialog' ||
            role === 'menu' ||
            role === 'listbox' ||
            role === 'tooltip' ||
            st.position === 'fixed' ||
            (st.position === 'absolute' && st.zIndex !== 'auto' && Number(st.zIndex) > 0)
          ) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      };

      const rawViolations = [];

      // 1. Horizontal overflow check
      const docEl = document.documentElement;
      const innerWidth = window.innerWidth;
      const scrollWidth = docEl.scrollWidth;
      if (scrollWidth > innerWidth + overflowTol) {
        let culprit = 'html';
        let maxRight = innerWidth;
        for (const el of document.querySelectorAll('body *')) {
          if (!isVisible(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.right > maxRight + overflowTol) {
            maxRight = r.right;
            culprit = describeEl(el);
          }
        }
        rawViolations.push({
          rule: 'horizontal-overflow',
          selector: culprit,
          detail: `documentElement.scrollWidth (${scrollWidth}px) > window.innerWidth (${innerWidth}px) + ${overflowTol}px (overflow ${(scrollWidth - innerWidth).toFixed(1)}px)`,
        });
      }

      // 2. Collect visible interactive controls for overlap check
      const controlSelector = 'button, [role="tab"], [role="switch"]';
      const controlEls = [...document.querySelectorAll(controlSelector)].filter(
        (el) => isVisible(el) && !isClippedByAncestor(el),
      );
      const elToIndex = new Map();
      controlEls.forEach((el, idx) => elToIndex.set(el, idx));

      const overlayLayerIds = new Map();
      let nextLayerId = 1;
      const getLayerKey = (el) => {
        const layerEl = getOverlayLayerId(el);
        if (!layerEl) return 0;
        if (!overlayLayerIds.has(layerEl)) {
          overlayLayerIds.set(layerEl, nextLayerId++);
        }
        return overlayLayerIds.get(layerEl);
      };

      const controlRects = controlEls.map((el, idx) => {
        const rect = el.getBoundingClientRect();
        const parentIds = [];
        let cur = el.parentElement;
        while (cur) {
          if (elToIndex.has(cur)) parentIds.push(elToIndex.get(cur));
          cur = cur.parentElement;
        }
        return {
          id: idx,
          layer: getLayerKey(el),
          selector: describeEl(el),
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          parentIds,
        };
      });

      // 3. Unellipsized text clipping check
      const textTargetSelector = [
        'button',
        '[role="tab"]',
        '[role="switch"]',
        'nav a',
        'nav button',
        '[role="menuitem"]',
        'h1',
        'h2',
        'h3',
        'h4',
      ].join(', ');

      const textEls = [...document.querySelectorAll(textTargetSelector)].filter(
        (el) => isVisible(el) && !isClippedByAncestor(el),
      );

      let textNodesChecked = 0;
      for (const el of textEls) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue; // Icon-only buttons with no text
        textNodesChecked += 1;

        const st = getComputedStyle(el);
        if (hasEllipsisOrClamp(el)) continue;

        const scrollX = isScrollableAxis(st, 'x');
        const scrollY = isScrollableAxis(st, 'y');

        const overflowX = !scrollX && el.scrollWidth > el.clientWidth + clipTol;
        const overflowY = !scrollY && el.scrollHeight > el.clientHeight + clipTol;

        if (overflowX || overflowY) {
          const parts = [];
          if (overflowX) {
            parts.push(
              `scrollWidth (${el.scrollWidth}px) > clientWidth (${el.clientWidth}px) by ${el.scrollWidth - el.clientWidth}px`,
            );
          }
          if (overflowY) {
            parts.push(
              `scrollHeight (${el.scrollHeight}px) > clientHeight (${el.clientHeight}px) by ${el.scrollHeight - el.clientHeight}px`,
            );
          }
          rawViolations.push({
            rule: 'text-clipped',
            selector: describeEl(el),
            detail: parts.join('; '),
          });
        }
      }

      return {
        rawViolations,
        controlRects,
        stats: {
          controlsChecked: controlRects.length,
          textNodesChecked,
        },
      };
    },
    { overflowTol: overflowTolerancePx, clipTol: clipTolerancePx },
  );

  const violations = measured.rawViolations.map((v) => ({
    ...v,
    context: contextLabel,
  }));

  // Group controls by overlay layer so distinct modals/popovers do not false-positive
  // against controls underneath them, while all same-layer controls are strictly checked.
  const byLayer = new Map();
  for (const rect of measured.controlRects) {
    const list = byLayer.get(rect.layer) ?? [];
    list.push(rect);
    byLayer.set(rect.layer, list);
  }

  for (const layerRects of byLayer.values()) {
    const overlaps = checkOverlap(layerRects, overlapTolerancePx);
    for (const hit of overlaps) {
      violations.push({
        rule: 'control-overlap',
        selector: `${hit.a.selector} <> ${hit.b.selector}`,
        detail: `bounding boxes overlap by ${hit.overlapWidth}px × ${hit.overlapHeight}px (limit <= ${overlapTolerancePx}px)`,
        context: contextLabel,
      });
    }
  }

  return {
    context: contextLabel,
    violations,
    stats: measured.stats,
  };
}

/**
 * Runs the full viewport × theme × scale audit matrix against a loaded page.
 */
export async function runMatrixAudit(
  page,
  {
    viewports = DEFAULT_VIEWPORTS,
    themes = DEFAULT_THEMES,
    scales = DEFAULT_SCALES,
    injectStress = false,
    pageLabel = '',
  } = {},
) {
  const allViolations = [];
  let matricesChecked = 0;

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const theme of themes) {
      for (const scale of scales) {
        const label = [
          pageLabel,
          `viewport=${vp.name}`,
          `theme=${theme}`,
          `scale=${scale}x`,
          injectStress ? 'stress=on' : null,
        ]
          .filter(Boolean)
          .join(' ');

        await applyThemeAndScale(page, { theme, scale, injectStress });
        const result = await auditPageGeometry(page, label);
        matricesChecked += 1;

        for (const v of result.violations) {
          allViolations.push({
            viewport: vp.name,
            theme,
            scale,
            pageLabel,
            rule: v.rule,
            selector: v.selector,
            detail: v.detail,
          });
        }
      }
    }
  }

  return { matricesChecked, violations: allViolations };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, LOOPBACK_HOST, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function makeLoopbackUrl(port) {
  return `http:${'//'.toString()}${LOOPBACK_HOST}:${port}`;
}

async function waitForHttpReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url} to become ready.`);
}

async function startSelfHostedTarget() {
  const distDir = path.join(REPO_ROOT, 'apps', 'web', 'dist');

  // 1. Prefer static `apps/web/dist` when built (fast, zero DB dependency).
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    const port = await getFreePort();
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      let filePath = path.join(distDir, safePath === '/' ? 'index.html' : safePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    await new Promise((resolve) => server.listen(port, LOOPBACK_HOST, resolve));
    return {
      url: makeLoopbackUrl(port),
      mode: 'static (apps/web/dist)',
      stop: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  // 2. Fallback: start Vite dev server from `apps/web/` if installed.
  const viteBin = path.join(REPO_ROOT, 'apps', 'web', 'node_modules', '.bin', 'vite');
  if (fs.existsSync(viteBin)) {
    const port = await getFreePort();
    const child = spawn(
      viteBin,
      ['--host', LOOPBACK_HOST, '--port', String(port), '--strictPort'],
      {
        cwd: path.join(REPO_ROOT, 'apps', 'web'),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const url = makeLoopbackUrl(port);
    try {
      await waitForHttpReady(url, 20000);
    } catch (err) {
      child.kill('SIGTERM');
      throw err;
    }
    return {
      url,
      mode: 'vite dev (apps/web/)',
      stop: async () => {
        if (!child.killed) {
          child.kill('SIGTERM');
          await new Promise((r) => setTimeout(r, 300));
          if (!child.killed) child.kill('SIGKILL');
        }
      },
    };
  }

  // 3. Fallback: launch real `fdbased serve` when DATABASE_URL is configured.
  const serverDir = path.join(REPO_ROOT, 'server');
  const debugBin = path.join(serverDir, 'target', 'debug', 'fdbased');
  const releaseBin = path.join(serverDir, 'target', 'release', 'fdbased');
  const binPath = fs.existsSync(debugBin)
    ? debugBin
    : fs.existsSync(releaseBin)
      ? releaseBin
      : null;

  if (binPath) {
    const port = await getFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-text-fit-'));
    const child = spawn(binPath, ['serve'], {
      cwd: serverDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        FDBASE_BIND: `${LOOPBACK_HOST}:${port}`,
        FDBASE_DATA_DIR: tmpDir,
        RUST_LOG: 'error',
      },
    });
    const url = makeLoopbackUrl(port);
    try {
      await waitForHttpReady(`${url}/api/v1/health`, 15000);
    } catch (err) {
      child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
    return {
      url,
      mode: `fdbased (${path.basename(path.dirname(binPath))})`,
      stop: async () => {
        if (!child.killed) {
          child.kill('SIGTERM');
          await new Promise((r) => setTimeout(r, 300));
          if (!child.killed) child.kill('SIGKILL');
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  }

  throw new Error(
    'Self-hosted mode requires apps/web/dist/index.html, apps/web/node_modules/.bin/vite, or server/target/{debug,release}/fdbased.',
  );
}

function parseCliArgs(argv) {
  let url = null;
  let selfHosted = false;
  let stress = false;
  let narrow = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') {
      url = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else if (arg === '--self-hosted') {
      selfHosted = true;
    } else if (arg === '--stress') {
      stress = true;
    } else if (arg === '--narrow') {
      narrow = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node tools/text-fit.mjs (--url <target-url> | --self-hosted) [--stress] [--narrow] [--json]',
          '',
          'Options:',
          '  --url <URL>     Target URL to audit in headless Chromium',
          '  --self-hosted   Auto-start local fdbased or static apps/web/dist server for audit',
          '  --stress        Inject golden long-word & bare-link stress corpus into headings/markers',
          '  --narrow        Include 688x720 and 768x768 narrow desktop viewports in audit matrix',
          '  --json          Print machine-readable JSON summary',
        ].join('\n'),
      );
      process.exit(0);
    }
  }

  return { url, selfHosted, stress, narrow, json };
}

async function main() {
  const { url, selfHosted, stress, narrow, json } = parseCliArgs(process.argv.slice(2));
  if (!url && !selfHosted) {
    console.error(
      'Usage: node tools/text-fit.mjs --url <target-url> | --self-hosted [--stress] [--narrow] [--json]',
    );
    process.exit(2);
  }

  let serverHandle = null;
  let browser = null;
  try {
    let targetUrl = url;
    if (selfHosted && !targetUrl) {
      serverHandle = await startSelfHostedTarget();
      targetUrl = serverHandle.url;
    }

    browser = await launchChromium();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 20000 }).catch(async () => {
      await page.goto(targetUrl, { waitUntil: 'load', timeout: 20000 });
    });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );

    const viewports = narrow ? [...DEFAULT_VIEWPORTS, ...NARROW_VIEWPORTS] : DEFAULT_VIEWPORTS;
    const { matricesChecked, violations } = await runMatrixAudit(page, {
      viewports,
      injectStress: stress,
    });

    if (json) {
      console.log(
        JSON.stringify(
          {
            url: targetUrl,
            mode: serverHandle?.mode ?? 'external',
            matricesChecked,
            violations,
          },
          null,
          2,
        ),
      );
    } else if (violations.length === 0) {
      console.log(`[PASS] text-fit: ${matricesChecked} matrices checked, 0 violations`);
    } else {
      for (const v of violations) {
        console.error(
          `[FAIL] viewport=${v.viewport} theme=${v.theme} scale=${v.scale}x rule=${v.rule} selector=${v.selector} detail=${v.detail}`,
        );
      }
      console.error(
        `[FAIL] text-fit: ${matricesChecked} matrices checked, ${violations.length} violation(s)`,
      );
    }

    if (violations.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    if (serverHandle) await serverHandle.stop();
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;

if (isMain) {
  main().catch((err) => {
    console.error(`[ERROR] text-fit: ${err?.stack || err}`);
    process.exit(1);
  });
}
