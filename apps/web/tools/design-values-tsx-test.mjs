import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDirectory, scanTsxSource } from './design-values-tsx.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_WEB_SRC = path.resolve(THIS_DIR, '../src');

describe('design-values-tsx: no-raw-color-in-tsx', () => {
  it('catches hex and rgb/hsl colors in JSX style, className, and SVG fill/stroke with exact lines', () => {
    const code = [
      'export function BadColors() {',
      '  return (',
      "    <div style={{ color: '#1a1c1f', background: 'rgba(0, 0, 0, 0.5)' }}>",
      '      <span className="text-red-500 bg-[#ff00aa]">Alert</span>',
      '      <svg><path fill="#3b6ea5" stroke="hsl(210, 50%, 40%)" /></svg>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    const violations = scanTsxSource('web/src/views/BadColors.tsx', code);
    const colorHits = violations.filter((v) => v.rule === 'no-raw-color-in-tsx');
    assert.equal(colorHits.length, 6);
    assert.deepEqual(
      colorHits.map((v) => v.line),
      [3, 3, 4, 4, 5, 5],
    );
    for (const v of colorHits) {
      assert.equal(v.rule, 'no-raw-color-in-tsx');
      assert.match(v.message, /Fix:/);
      assert.match(v.message, /theme\.css|currentColor/);
    }
  });

  it('allows CSS variables, currentColor, SVG url(#id), and non-JSX API preset constants', () => {
    const code = [
      "const DEFAULT_AVATAR_COLORS = ['#3b6ea5', '#537a5a'];",
      "const apiPayload = { accent_color: '#1a1c1f' };",
      'export function GoodColors({ swatch }: { swatch: string }) {',
      '  return (',
      '    <div className="roster-item" style={{ color: \'var(--text)\', backgroundColor: `var(${swatch})` }}>',
      '      <svg><path fill="currentColor" stroke="url(#grad-1)" /></svg>',
      '      <span>{DEFAULT_AVATAR_COLORS[0]} {apiPayload.accent_color}</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    assert.deepEqual(scanTsxSource('web/src/views/GoodColors.tsx', code), []);
  });
});

describe('design-values-tsx: no-hardcoded-px-in-style', () => {
  it('catches hardcoded px/rem/numeric fontSize, borderRadius, and padding/margin in JSX style', () => {
    const code = [
      'export function BadSpacing() {',
      '  return (',
      '    <div',
      '      style={{',
      "        fontSize: '14px',",
      '        borderRadius: 8,',
      "        padding: '12px',",
      "        marginTop: '1.5rem',",
      '      }}',
      '    />',
      '  );',
      '}',
    ].join('\n');

    const violations = scanTsxSource('web/src/views/BadSpacing.tsx', code);
    assert.equal(violations.length, 4);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: 'no-hardcoded-px-in-style', line: 5 },
        { rule: 'no-hardcoded-px-in-style', line: 6 },
        { rule: 'no-hardcoded-px-in-style', line: 7 },
        { rule: 'no-hardcoded-px-in-style', line: 8 },
      ],
    );
    for (const v of violations) {
      assert.match(v.message, /Fix:/);
      assert.match(v.message, /theme\.css/);
    }
  });

  it('allows dynamic runtime geometry, CSS custom properties, zero values, and CSS tokens', () => {
    const code = [
      'export function GoodGeometry({ colWidth, depth }: { colWidth: number; depth: number }) {',
      '  return (',
      '    <div',
      '      style={{',
      '        width: `${colWidth}px`,',
      '        paddingLeft: `${depth * 14}px`,',
      "        '--col-width': '16px',",
      '        margin: 0,',
      "        fontSize: 'var(--text-body)',",
      "        borderRadius: 'var(--radius-m)',",
      '      } as React.CSSProperties}',
      '    />',
      '  );',
      '}',
    ].join('\n');

    assert.deepEqual(scanTsxSource('web/src/views/GoodGeometry.tsx', code), []);
  });
});

describe('design-values-tsx: no-transition-all-in-tsx', () => {
  it('catches transition: all in style and transition-all in className/strings', () => {
    const code = [
      'export function BadMotion() {',
      '  return (',
      "    <button className=\"btn transition-all\" style={{ transition: 'all 0.2s ease' }}>",
      '      Go',
      '    </button>',
      '  );',
      '}',
    ].join('\n');

    const violations = scanTsxSource('web/src/views/BadMotion.tsx', code);
    assert.equal(violations.length, 2);
    for (const v of violations) {
      assert.equal(v.rule, 'no-transition-all-in-tsx');
      assert.equal(v.line, 3);
      assert.match(v.message, /Fix:/);
      assert.match(v.message, /theme\.css/);
    }
  });

  it('allows explicit property transitions and ignores comments', () => {
    const code = [
      '// transition-all in a comment should be ignored',
      'export function GoodMotion() {',
      '  return (',
      '    <button',
      '      className="press"',
      "      style={{ transition: 'background-color var(--hover), color var(--hover)' }}",
      '    >',
      '      Go',
      '    </button>',
      '  );',
      '}',
    ].join('\n');

    assert.deepEqual(scanTsxSource('web/src/views/GoodMotion.tsx', code), []);
  });
});

describe('design-values-tsx: no-opacity-text-graying', () => {
  it('catches fractional opacity in JSX style and opacity-50 / opacity-60 in className', () => {
    const code = [
      'export function BadGraying() {',
      '  return (',
      '    <div>',
      '      <span style={{ opacity: 0.5 }}>Muted A</span>',
      '      <span className="label opacity-50">Muted B</span>',
      '      <span className={`label ${true ? "opacity-60" : ""}`}>Muted C</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    const violations = scanTsxSource('web/src/views/BadGraying.tsx', code);
    assert.equal(violations.length, 3);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: 'no-opacity-text-graying', line: 4 },
        { rule: 'no-opacity-text-graying', line: 5 },
        { rule: 'no-opacity-text-graying', line: 6 },
      ],
    );
    for (const v of violations) {
      assert.match(v.message, /Fix:/);
      assert.match(v.message, /--secondary|--tertiary/);
    }
  });

  it('allows opacity: 0, opacity: 1, opacity-0, opacity-100, and semantic ink tokens', () => {
    const code = [
      'export function GoodInk() {',
      '  return (',
      '    <div>',
      '      <span style={{ opacity: 0 }}>Hidden</span>',
      '      <span style={{ opacity: 1 }}>Visible</span>',
      '      <span className="opacity-0 opacity-100" style={{ color: \'var(--secondary)\' }}>Muted</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    assert.deepEqual(scanTsxSource('web/src/views/GoodInk.tsx', code), []);
  });
});

describe('design-values-tsx: real repository scan', () => {
  it('passes cleanly with 0 violations on real web/src', () => {
    const violations = scanDirectory(REAL_WEB_SRC);
    assert.deepEqual(violations, []);
  });
});
