import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  NARROW_VIEWPORTS,
  STRESS_PHRASE,
  auditPageGeometry,
  checkOverlap,
  launchChromium,
  loadGoldenFixtures,
  runMatrixAudit,
} from './text-fit.mjs';

function toDataUrl(html) {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

describe('checkOverlap (pure geometry unit tests)', () => {
  it('flags two same-layer controls overlapping by more than 2px on both axes', () => {
    const hits = checkOverlap([
      { id: 1, selector: 'button#a', left: 10, right: 110, top: 10, bottom: 50, parentIds: [] },
      { id: 2, selector: 'button#b', left: 90, right: 190, top: 20, bottom: 60, parentIds: [] },
    ]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].overlapWidth, 20);
    assert.equal(hits[0].overlapHeight, 30);
  });

  it('allows adjacent controls touching within <= 2px tolerance', () => {
    const hits = checkOverlap([
      { id: 1, selector: 'button#a', left: 10, right: 100, top: 10, bottom: 40, parentIds: [] },
      { id: 2, selector: 'button#b', left: 98.5, right: 180, top: 10, bottom: 40, parentIds: [] },
    ]);
    assert.equal(hits.length, 0);
  });

  it('excludes nested ancestor/descendant controls', () => {
    const hits = checkOverlap([
      { id: 1, selector: 'button#outer', left: 0, right: 200, top: 0, bottom: 60, parentIds: [] },
      { id: 2, selector: 'button#inner', left: 20, right: 80, top: 10, bottom: 50, parentIds: [1] },
    ]);
    assert.equal(hits.length, 0);
  });
});

describe('text-fit Playwright geometric assertions', () => {
  let browser;
  let context;
  let page;

  before(async () => {
    browser = await launchChromium();
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    page = await context.newPage();
  });

  after(async () => {
    if (browser) await browser.close();
  });

  it('passes with 0 violations on a clean responsive page across 2 viewports x 2 themes x 2 scales', async () => {
    const cleanHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>
    :root { --scale: 1; --bg: #fff; --fg: #111; --btn: #eee; }
    html[data-theme="dark"] { --bg: #181818; --fg: #dfdfdf; --btn: #2d2d2d; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; font-size: calc(14px * var(--scale)); }
    header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: calc(20px * var(--scale)); max-width: 100%; overflow-wrap: anywhere; }
    nav { display: flex; flex-wrap: wrap; gap: 10px; }
    button, [role="tab"], [role="switch"] {
      padding: 8px 14px;
      border: 1px solid #888;
      border-radius: 8px;
      background: var(--btn);
      color: var(--fg);
      font-size: inherit;
      white-space: nowrap;
    }
    .ellipsized-btn {
      max-width: 160px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hidden-btn { display: none; }
  </style>
</head>
<body>
  <header>
    <h1 data-text-fit-stress>FDBase 工作台</h1>
    <nav aria-label="主导航">
      <button type="button">对话工作台</button>
      <button type="button" role="tab" aria-selected="true">审批中心</button>
      <button type="button" role="switch" aria-checked="false">深色模式</button>
      <button type="button" class="ellipsized-btn">${STRESS_PHRASE}</button>
      <button type="button" class="hidden-btn">隐藏按钮</button>
    </nav>
  </header>
</body>
</html>`;

    await page.goto(toDataUrl(cleanHtml));
    const { matricesChecked, violations } = await runMatrixAudit(page, {
      injectStress: true,
    });
    assert.equal(matricesChecked, 8);
    assert.deepEqual(violations, []);
  });

  it('detects horizontal-overflow when an element exceeds viewport width (width: 1600px)', async () => {
    const overflowHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 0; }
    .wide-box { width: 1600px; height: 80px; background: #ccc; }
  </style>
</head>
<body>
  <div class="wide-box">Wide element</div>
</body>
</html>`;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(toDataUrl(overflowHtml));
    const result = await auditPageGeometry(page, 'overflow-fixture');
    const hit = result.violations.find((v) => v.rule === 'horizontal-overflow');
    assert.ok(hit, `Expected horizontal-overflow violation, got: ${JSON.stringify(result.violations)}`);
    assert.match(hit.selector, /\.wide-box/);
  });

  it('detects control-overlap when two visible buttons overlap via negative margin', async () => {
    const overlapHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 20px; display: flex; }
    button { width: 120px; height: 40px; }
    #btn-b { margin-left: -40px; }
  </style>
</head>
<body>
  <button id="btn-a" type="button">操作 A</button>
  <button id="btn-b" type="button">操作 B</button>
</body>
</html>`;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(toDataUrl(overlapHtml));
    const result = await auditPageGeometry(page, 'overlap-fixture');
    const hit = result.violations.find((v) => v.rule === 'control-overlap');
    assert.ok(hit, `Expected control-overlap violation, got: ${JSON.stringify(result.violations)}`);
    assert.match(hit.selector, /#btn-a/);
    assert.match(hit.selector, /#btn-b/);
  });

  it('detects text-clipped when a narrow button overflows long text without ellipsis', async () => {
    const clippedHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 20px; }
    #clipped-btn {
      width: 80px;
      height: 36px;
      overflow: hidden;
      white-space: nowrap;
      /* intentionally missing text-overflow: ellipsis */
    }
  </style>
</head>
<body>
  <button id="clipped-btn" type="button">超长按钮标签_VeryLongUnellipsizedButtonLabel</button>
</body>
</html>`;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(toDataUrl(clippedHtml));
    const result = await auditPageGeometry(page, 'clipped-fixture');
    const hit = result.violations.find((v) => v.rule === 'text-clipped');
    assert.ok(hit, `Expected text-clipped violation, got: ${JSON.stringify(result.violations)}`);
    assert.match(hit.selector, /#clipped-btn/);
  });

  it('loads golden long-words and bare-links fixtures and audits 688/768px narrow viewports cleanly', async () => {
    const fixtures = loadGoldenFixtures();
    assert.equal(Object.keys(fixtures.longWords.fields).length, 42);
    assert.equal(fixtures.bareLinks.cases.length, 21);
    assert.ok(fixtures.stressCorpus.length >= 44);

    const narrowHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; }
    h1, p { margin: 0 0 8px; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
  </style>
</head>
<body>
  <h1 data-text-fit-stress>Heading</h1>
  <p data-text-fit-stress>Body link</p>
</body>
</html>`;

    await page.goto(toDataUrl(narrowHtml));
    const { matricesChecked, violations } = await runMatrixAudit(page, {
      viewports: NARROW_VIEWPORTS,
      injectStress: true,
    });
    assert.equal(matricesChecked, 8);
    assert.deepEqual(violations, []);
  });
});
