// Zero-drift palette parity gate between apps/web/src/styles/theme.css and
// docs/contracts/mobile/tone-tokens.json (inspired by Codync tools/phone-palette-test.mjs).
//
// Run: node --test tools/palette-parity-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THEME_CSS_PATH = path.join(ROOT_DIR, 'apps/web/src/styles/theme.css');
const TONE_TOKENS_PATH = path.join(ROOT_DIR, 'docs/contracts/mobile/tone-tokens.json');

function extractBlockVars(source, marker) {
  const startIdx = source.indexOf(marker);
  assert.ok(startIdx >= 0, `expected CSS block marker "${marker}" in apps/web/src/styles/theme.css`);
  const braceStart = source.indexOf('{', startIdx);
  assert.ok(braceStart >= 0, `expected opening brace for "${marker}"`);
  let depth = 0;
  let endIdx = -1;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  assert.ok(endIdx > braceStart, `unterminated CSS block for "${marker}"`);
  const block = source.slice(braceStart + 1, endIdx);
  const vars = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

function resolveCssValue(val, map, depth = 0) {
  if (!val || depth > 5) return val;
  const resolved = val.replace(
    /var\((--[a-z0-9-]+)\)/gi,
    (_, name) => map[name] ?? `var(${name})`,
  );
  if (resolved !== val) {
    return resolveCssValue(resolved, map, depth + 1);
  }
  return resolved.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isColorTokenValue(value) {
  return /^(#[0-9a-f]{3,8}|rgba?\(|color-mix\()/i.test(value);
}

const themeCss = fs.readFileSync(THEME_CSS_PATH, 'utf8');
const toneTokens = JSON.parse(fs.readFileSync(TONE_TOKENS_PATH, 'utf8'));

const lightVars = extractBlockVars(themeCss, ":root,\nhtml[data-theme='light']");
const explicitDarkVars = extractBlockVars(
  themeCss,
  "/* Explicit Dark Theme Override */\nhtml[data-theme='dark']",
);
const mediaDarkVars = extractBlockVars(themeCss, ":root:not([data-theme='light'])");

test('theme.css explicit dark theme and prefers-color-scheme dark stay in exact parity', () => {
  assert.deepEqual(
    mediaDarkVars,
    explicitDarkVars,
    'media query dark tokens and html[data-theme="dark"] tokens must match exactly',
  );
});

test('theme.css color tokens match docs/contracts/mobile/tone-tokens.json themeCssPalette with zero drift', () => {
  const palette = toneTokens.themeCssPalette;
  assert.ok(palette && typeof palette === 'object', 'tone-tokens.json must define themeCssPalette');

  const cssColorKeys = Object.keys(lightVars)
    .filter((key) => key !== '--text-rgb' && isColorTokenValue(resolveCssValue(lightVars[key], lightVars)))
    .sort();
  const tokenColorKeys = Object.keys(palette).sort();

  assert.deepEqual(
    tokenColorKeys,
    cssColorKeys,
    'themeCssPalette keys must match every color CSS custom property in apps/web/src/styles/theme.css',
  );

  for (const key of cssColorKeys) {
    const expectedLight = resolveCssValue(lightVars[key], lightVars);
    const darkRaw = explicitDarkVars[key] ?? lightVars[key];
    const expectedDark = resolveCssValue(darkRaw, { ...lightVars, ...explicitDarkVars });

    assert.equal(
      palette[key].light.toLowerCase(),
      expectedLight,
      `light color drift on ${key}`,
    );
    assert.equal(
      palette[key].dark.toLowerCase(),
      expectedDark,
      `dark color drift on ${key}`,
    );
  }
});

test('core Tone UI semantic tokens in tone-tokens.json match theme.css ground, ink, and status colors', () => {
  const semanticMappings = [
    [toneTokens.colors.surfaces.bg, '--background'],
    [toneTokens.colors.surfaces.bgSurface, '--surface'],
    [toneTokens.colors.surfaces.bgPopover, '--panel'],
    [toneTokens.colors.surfaces.bgElevated, '--sheet'],
    [toneTokens.colors.surfaces.bgBubble, '--chat-agent'],
    [toneTokens.colors.ink.ink, '--text'],
    [toneTokens.colors.ink.inkSecondary, '--secondary'],
    [toneTokens.colors.ink.inkMuted, '--tertiary'],
    [toneTokens.colors.ink.inkOnPrimary, '--on-accent'],
    [toneTokens.colors.ink.inkOnDanger, '--on-danger'],
    [toneTokens.colors.ink.inkOnWarning, '--on-warning'],
    [toneTokens.colors.brandAndActions.primary, '--accent-fill'],
    [toneTokens.colors.status.danger, '--danger'],
    [toneTokens.colors.status.dangerSolid, '--danger-fill'],
    [toneTokens.colors.status.warning, '--warning'],
    [toneTokens.colors.status.warningInk, '--attention'],
    [toneTokens.colors.status.success, '--added'],
  ];

  for (const [token, cssVar] of semanticMappings) {
    assert.ok(token, `missing semantic token for ${cssVar}`);
    assert.equal(token.cssVar, cssVar, `semantic token cssVar mismatch for ${cssVar}`);
    const expectedLight = resolveCssValue(lightVars[cssVar], lightVars);
    const expectedDark = resolveCssValue(
      explicitDarkVars[cssVar] ?? lightVars[cssVar],
      { ...lightVars, ...explicitDarkVars },
    );
    assert.equal(token.light.hex.toLowerCase(), expectedLight, `semantic light hex drift on ${cssVar}`);
    assert.equal(token.dark.hex.toLowerCase(), expectedDark, `semantic dark hex drift on ${cssVar}`);
  }
});

test('radii and spacing scales in tone-tokens.json match theme.css', () => {
  for (const [step, px] of Object.entries(toneTokens.radii.themeCssScalePx)) {
    const cssVal = lightVars[`--radius-${step}`];
    assert.equal(`${px}px`, cssVal, `radius drift on --radius-${step}`);
  }
  for (const [step, px] of Object.entries(toneTokens.spacing.themeCssScalePx)) {
    const cssVal = lightVars[`--space-${step}`];
    assert.equal(`${px}px`, cssVal, `spacing drift on --space-${step}`);
  }
});

test('spacing and radius rulers are strictly monotonic, grid-aligned, and concentric across mobile/web', () => {
  const cssSpaceEntries = Object.entries(toneTokens.spacing.themeCssScalePx)
    .map(([k, v]) => [Number(k), v])
    .sort((a, b) => a[0] - b[0]);
  assert.ok(cssSpaceEntries.length >= 10, 'expected full spacing ruler in tone-tokens.json');
  for (let i = 0; i < cssSpaceEntries.length; i++) {
    const [keyNum, px] = cssSpaceEntries[i];
    assert.equal(keyNum, px, `spacing token key --space-${keyNum} must equal ${px}px`);
    assert.equal(px % 2, 0, `spacing step ${px}px must align to the 2px/4px grid`);
    if (i > 0) {
      assert.ok(px > cssSpaceEntries[i - 1][1], 'spacing ruler must be strictly increasing');
    }
  }

  for (const [step, pt] of Object.entries(toneTokens.spacing.scalePtDp)) {
    assert.equal(pt % 2, 0, `mobile spacing.scalePtDp[${step}] (${pt}pt) must align to 2pt grid`);
    if (pt <= 40) {
      assert.equal(
        lightVars[`--space-${pt}`],
        `${pt}px`,
        `mobile spacing step ${step} (${pt}pt) missing matching --space-${pt} in theme.css`,
      );
    }
  }

  for (const [name, pt] of Object.entries(toneTokens.spacing.semanticPtDp)) {
    assert.ok(pt > 0 && pt % 2 === 0, `semantic spacing ${name} (${pt}pt) must be a positive 2pt multiple`);
  }

  const radiusCrossMap = [
    ['sm', '--radius-xs'],
    ['md', '--radius-s'],
    ['lg', '--radius-l'],
    ['xl', '--radius-xl'],
  ];
  for (const [mobileKey, cssVar] of radiusCrossMap) {
    const pt = toneTokens.radii.scalePtDp[mobileKey];
    assert.equal(lightVars[cssVar], `${pt}px`, `radius parity drift between scalePtDp.${mobileKey} and ${cssVar}`);
  }

  assert.equal(
    toneTokens.radii.scalePtDp.xl - toneTokens.radii.scalePtDp.sm,
    toneTokens.radii.scalePtDp.lg,
    'concentric radius rule R_inner = R_outer - padding must hold for xl - sm == lg',
  );
});
