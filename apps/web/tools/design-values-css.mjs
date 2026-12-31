// Adapted from Codync's (Apache-2.0) design-values-css.mjs.
// Enforces theme.css tokens across all stylesheets in web/src/:
// - Zero raw hex/rgb/rgba/hsl/hsla/color-mix values outside theme.css
// - Zero off-scale padding/margin/gap, border-radius, or font-size values
//   unless explicitly justified with `/* stylelint-disable codync/design-values -- <reason> */`.
import stylelint from 'stylelint';

const LENGTHS = {
  space: {
    label: 'spacing',
    property: /^(?:padding|margin)(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?$|^(?:row-|column-)?gap$/,
    unit: 'px|rem|em',
    list: [
      { px: 2, token: 'var(--space-2)' },
      { px: 4, token: 'var(--space-4)' },
      { px: 6, token: 'var(--space-6)' },
      { px: 8, token: 'var(--space-8)' },
      { px: 10, token: 'var(--space-10)' },
      { px: 12, token: 'var(--space-12)' },
      { px: 14, token: 'var(--space-14)' },
      { px: 16, token: 'var(--space-16)' },
      { px: 20, token: 'var(--space-20)' },
      { px: 24, token: 'var(--space-24)' },
      { px: 32, token: 'var(--space-32)' },
      { px: 40, token: 'var(--space-40)' },
    ],
  },
  radius: {
    label: 'border-radius',
    property: /^border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius$/,
    unit: 'px|rem|em|%',
    list: [
      { px: 6, token: 'var(--radius-xs)' },
      { px: 10, token: 'var(--radius-s)' },
      { px: 12, token: 'var(--radius-m)' },
      { px: 16, token: 'var(--radius-l)' },
      { px: 22, token: 'var(--radius-xl)' },
      { px: 999, token: 'var(--radius-pill)' },
    ],
  },
  type: {
    label: 'font-size',
    property: /^font-size$/,
    unit: 'px|rem|em|%',
    list: [
      { px: 10, token: 'var(--badge-text)' },
      { px: 12, token: 'var(--text-caption)' },
      { px: 13, token: 'var(--text-callout)' },
      { px: 14, token: 'var(--text-body)' },
      { px: 16, token: 'var(--text-title3)' },
      { px: 18, token: 'var(--text-title2)' },
      { px: 20, token: 'var(--text-title)' },
      { px: 26, token: 'var(--text-large-title)' },
      { px: 48, token: 'var(--text-display)' },
    ],
  },
};

const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lch|lab|color-mix)\s*\(/gi;

// A mask's colors are only how much shows, never seen.
const MASK = /^(?:-webkit-)?mask|^--[\w-]*mask$/;
// A type size the reader's text size scales: the token does that by itself.
const SCALED = /calc\(\s*(?:([\d.]+)px\s*\*\s*var\(--scale\)|var\(--scale\)\s*\*\s*([\d.]+)px)\s*\)/g;

function nearest(list, px) {
  if (!Number.isFinite(px)) return [];
  let best = Infinity;
  let matches = [];
  for (const item of list) {
    const dist = Math.abs(item.px - px);
    if (dist < best) {
      best = dist;
      matches = [item];
    } else if (dist === best) {
      matches.push(item);
    }
  }
  return matches;
}

function offScale(length, text, px, signed) {
  const near = nearest(length.list, px);
  const suggestion = near.length
    ? ` Nearest token: ${near.map(signed).join(' or ')}.`
    : '';
  return `Off-scale ${length.label} value "${text}". Use a theme.css token.${suggestion}`;
}

function colors(value) {
  const found = [];
  for (const m of value.matchAll(RAW_COLOR)) {
    found.push({
      index: m.index,
      length: m[0].length,
      message: `Raw color "${m[0]}" is not allowed outside theme.css. Use a semantic color token (e.g. var(--text), var(--surface), var(--border)).`,
    });
  }
  return found;
}

/** Whether `index` of a value is inside math (`calc()`, `clamp()`, …), where a token can be multiplied as it is. */
function inMath(value, index) {
  const open = [];
  for (const m of value.slice(0, index).matchAll(/([\w-]*)\(|\)/g)) {
    if (m[0] === ')') open.pop();
    else open.push(m[1]);
  }
  return open.some((name) => /^(calc|min|max|clamp|round)$/.test(name));
}

/** The lengths a value spells out, `[{ index, text, px, math }]`: `px` is NaN in another unit. */
function lengths(kind, value) {
  const found = [];
  if (kind === 'type') {
    for (const m of value.matchAll(SCALED)) {
      found.push({ index: m.index, text: m[0], px: Number(m[1] ?? m[2]), math: false });
    }
    value = value.replace(SCALED, (text) => ' '.repeat(text.length));
  }
  const re = new RegExp(`(?<![\\w#.-])(-?\\d*\\.?\\d+)(${LENGTHS[kind].unit})(?![\\w-])`, 'gi');
  for (const m of value.matchAll(re)) {
    // A circle and the inherited font size are relative to their surroundings.
    if ((kind === 'radius' && m[0] === '50%') || (kind === 'type' && /^(1em|100%)$/i.test(m[0]))) {
      continue;
    }
    if (Number(m[1]) !== 0) {
      found.push({
        index: m.index,
        text: m[0],
        px: m[2].toLowerCase() === 'px' ? Number(m[1]) : NaN,
        math: inMath(value, m.index),
      });
    }
  }
  return found;
}

/** What is wrong in a declaration: `[{ index, length, message, fix? }]`. */
export function problems(property, value) {
  const found = [];
  for (const [kind, length] of Object.entries(LENGTHS)) {
    if (!length.property.test(property)) continue;
    for (const { index, text, px, math } of lengths(kind, value)) {
      const signed = ({ token }) => (!(px < 0) ? token : math ? `-1 * ${token}` : `calc(-1 * ${token})`);
      const [near, ...more] = nearest(length.list, Math.abs(px));
      if (kind === 'type' && math) {
        found.push({
          index,
          length: text.length,
          message: `${text} in a calculation: write the token alone (${near?.token ?? 'var(--text-…)'}), which follows the reader's text size by itself.`,
        });
      } else if (near && !more.length && near.px === Math.abs(px)) {
        found.push({
          index,
          length: text.length,
          message: `Write ${text} as ${signed(near)}, the token that holds it.`,
          fix: signed(near),
        });
      } else {
        found.push({
          index,
          length: text.length,
          message: offScale(length, text, Math.abs(px), signed),
        });
      }
    }
  }
  return MASK.test(property) ? found : [...found, ...colors(value)];
}

const ruleName = 'codync/design-values';
const { report, ruleMessages, validateOptions } = stylelint.utils;
const messages = ruleMessages(ruleName, { rejected: (message) => message });

const rule = (on) => (root, result) => {
  if (!validateOptions(result, ruleName, { actual: on, possible: [true] })) return;
  const theme = /[\\/]styles[\\/]theme\.css$/.test(root.source?.input.file ?? '');
  root.walkDecls((decl) => {
    // The theme is where a token gets its value.
    if (theme && decl.prop.startsWith('--')) return;
    const at = decl.toString().indexOf(decl.value, decl.prop.length);
    for (const { index, length, message, fix } of problems(decl.prop, decl.value).sort((a, b) => b.index - a.index)) {
      report({
        result,
        ruleName,
        node: decl,
        index: at + index,
        endIndex: at + index + length,
        message: messages.rejected(message),
        fix: fix && (() => {
          decl.value = decl.value.slice(0, index) + fix + decl.value.slice(index + length);
        }),
      });
    }
  });
};

rule.ruleName = ruleName;
rule.messages = messages;
rule.meta = { fixable: true };

export default stylelint.createPlugin(ruleName, rule);
