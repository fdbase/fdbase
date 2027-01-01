import type { KeyboardEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ARTIFACT_SANDBOX_ATTR } from '../components/ArtifactViewerDrawer';
import type { LocalRunTurn } from '../views/chat-local-harness';
import { MarkdownText } from '../views/chat/MarkdownText';
import { applyLocalRunEventToTurns } from '../views/chat/useChatSessionController';
import {
  guardFormImeEnter,
  isImeComposingKeyEvent,
  shouldIgnoreDialogEscape,
} from './ime';

const NODE_FS_SPECIFIER = 'node:fs';
const NODE_OS_SPECIFIER = 'node:os';
const NODE_PATH_SPECIFIER = 'node:path';
const CSS_CHECKER_SPECIFIER = '../../tools/check-css-vars.mjs';

const { mkdtempSync, readFileSync, rmSync, writeFileSync } = (await import(
  NODE_FS_SPECIFIER
)) as {
  mkdtempSync(prefix: string): string;
  readFileSync(path: URL | string, encoding: 'utf8'): string;
  rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
};
const { tmpdir } = (await import(NODE_OS_SPECIFIER)) as { tmpdir(): string };
const { join } = (await import(NODE_PATH_SPECIFIER)) as {
  join(...parts: string[]): string;
};
const { findUndefinedCssVars } = (await import(CSS_CHECKER_SPECIFIER)) as {
  findUndefinedCssVars(
    srcRoot?: string,
  ): Array<{ file: string; line: number; varName: string }>;
};

describe('Wave 1 Web Security: PublicShareView Markdown XSS & Artifact sandbox', () => {
  it('blocks javascript:, control-char obfuscated javascript:, //evil.com, data:, and sanitizes valid links in MarkdownText(allowArtifacts=false)', () => {
    const md = [
      '[Safe](https://example.com/\u200bdocs)',
      '[Mail](mailto:team@example.com)',
      '[JS](javascript:alert(1))',
      '[ObfJS](java\u0000script:alert(1))',
      '[ProtoRel](//evil.com/phish)',
      '[DataUrl](data:text/html,<script>alert(1)</script>)',
      '[VbUrl](vbscript:msgbox(1))',
    ].join('\n\n');

    const html = renderToStaticMarkup(
      <MarkdownText
        content={md}
        className="public-share-markdown"
        allowArtifacts={false}
      />,
    );

    // Safe https link has zero-width char stripped by sanitizeHref
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('href="mailto:team@example.com"');

    // All unsafe schemes and protocol-relative URLs render as inert spans with no href
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('//evil.com');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('vbscript:');
    expect(html).toContain('<span class="md-unsafe-link">JS</span>');
    expect(html).toContain('<span class="md-unsafe-link">ObfJS</span>');
    expect(html).toContain('<span class="md-unsafe-link">ProtoRel</span>');
    expect(html).toContain('<span class="md-unsafe-link">DataUrl</span>');
    expect(html).toContain('<span class="md-unsafe-link">VbUrl</span>');
  });

  it('PublicShareView reuses MarkdownText(allowArtifacts=false) without duplicated Markdown parser', () => {
    const src = readFileSync(
      new URL('../views/PublicShareView.tsx', import.meta.url),
      'utf8',
    );
    expect(src).toContain('<MarkdownText');
    expect(src).toContain('allowArtifacts={false}');
    expect(src).not.toContain('parseShareMarkdownBlocks');
    expect(src).not.toContain('renderShareInline');
  });

  it('ArtifactViewerDrawer iframe sandbox omits allow-downloads, allow-same-origin, and allow-top-navigation', () => {
    expect(ARTIFACT_SANDBOX_ATTR).toContain('allow-scripts');
    expect(ARTIFACT_SANDBOX_ATTR).toContain('allow-forms');
    expect(ARTIFACT_SANDBOX_ATTR).not.toContain('allow-downloads');
    expect(ARTIFACT_SANDBOX_ATTR).not.toContain('allow-same-origin');
    expect(ARTIFACT_SANDBOX_ATTR).not.toContain('allow-top-navigation');
  });
});

describe('Wave 1 React 19 State Purity: useChatSessionController local run reducer', () => {
  it('applyLocalRunEventToTurns is pure, idempotent under StrictMode double-invoke, and never mutates input', () => {
    const initial: LocalRunTurn[] = [
      {
        runId: 'run-1',
        conversationId: 'conv-1',
        engineId: 'claude',
        engineLabel: 'Claude',
        cwd: '/workspace',
        prompt: 'hello',
        content: 'partial',
        thinking: '',
        status: 'streaming',
        toolSteps: [],
        diffPatches: [],
        permissions: [],
        createdAt: '2026-01-01T00:00:00Z',
      },
    ];
    const snapshot = structuredClone(initial);

    const completeEv = {
      runId: 'run-1',
      type: 'completed',
      payload: { content: 'done' },
    };

    const first = applyLocalRunEventToTurns(initial, 'run-1', completeEv);
    const second = applyLocalRunEventToTurns(initial, 'run-1', completeEv);

    expect(initial).toEqual(snapshot);
    expect(first).toEqual(second);
    expect(first[0].status).toBe('completed');

    // Non-matching runId returns the exact same array reference
    const unmatched = applyLocalRunEventToTurns(initial, 'run-other', completeEv);
    expect(unmatched).toBe(initial);
  });

  it('useChatSessionController has no setActiveLocalRunId call inside subscribeLocalHarnessRunEvents / setLocalTurns updater', () => {
    const src = readFileSync(
      new URL('../views/chat/useChatSessionController.ts', import.meta.url),
      'utf8',
    );
    const subMatch = src.match(
      /subscribeLocalHarnessRunEvents\(\(ev\)\s*=>\s*\{[\s\S]*?\}\);/,
    );
    expect(subMatch).not.toBeNull();
    expect(subMatch![0]).not.toContain('setActiveLocalRunId');
    expect(subMatch![0]).toContain('applyLocalRunEventToTurns');
  });
});

describe('Wave 1 CJK IME Protection: Dialog Escape & Form Enter guards', () => {
  it('ignores Dialog Escape during IME composition (isComposing or keyCode 229) and allows normal Escape', () => {
    expect(
      shouldIgnoreDialogEscape({
        key: 'Escape',
        nativeEvent: { isComposing: true },
      }),
    ).toBe(true);
    expect(
      shouldIgnoreDialogEscape({
        key: 'Escape',
        keyCode: 229,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreDialogEscape({
        key: 'Escape',
        nativeEvent: { isComposing: false, keyCode: 27 },
      }),
    ).toBe(false);
    expect(
      shouldIgnoreDialogEscape({
        key: 'Enter',
        nativeEvent: { isComposing: true },
      }),
    ).toBe(false);
  });

  it('guardFormImeEnter prevents default only when Enter is pressed during IME composition', () => {
    const preventComposing = vi.fn();
    guardFormImeEnter({
      key: 'Enter',
      nativeEvent: { isComposing: true },
      preventDefault: preventComposing,
    } as unknown as KeyboardEvent<HTMLFormElement>);
    expect(preventComposing).toHaveBeenCalledTimes(1);

    const prevent229 = vi.fn();
    guardFormImeEnter({
      key: 'Enter',
      keyCode: 229,
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault: prevent229,
    } as unknown as KeyboardEvent<HTMLFormElement>);
    expect(prevent229).toHaveBeenCalledTimes(1);

    const preventNormal = vi.fn();
    guardFormImeEnter({
      key: 'Enter',
      keyCode: 13,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: preventNormal,
    } as unknown as KeyboardEvent<HTMLFormElement>);
    expect(preventNormal).not.toHaveBeenCalled();

    expect(isImeComposingKeyEvent(null)).toBe(false);
  });

  it('Dialog.tsx guards escape-key dismissal during IME composition', () => {
    const dialogSrc = readFileSync(
      new URL('../primitives/Dialog.tsx', import.meta.url),
      'utf8',
    );
    expect(dialogSrc).toContain('shouldIgnoreDialogEscape');
    expect(dialogSrc).toContain("reason === 'escape-key'");
    expect(dialogSrc).toContain('eventDetails.cancel()');
  });
});

describe('Wave 1 CSS Custom Property Integrity & Tone UI controls.css', () => {
  it('apps/web/src/**/*.css has zero undefined var(--*) references', () => {
    expect(findUndefinedCssVars()).toEqual([]);
  });

  it('check-css-vars detects undefined CSS custom properties in stylesheets', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'fdbase-css-vars-'));
    try {
      writeFileSync(
        join(tempDir, 'theme.css'),
        ':root { --known-ink: CanvasText; }\n',
        'utf8',
      );
      writeFileSync(
        join(tempDir, 'bad.css'),
        '.a { color: var(--known-ink); background: var(--missing-surface); }\n',
        'utf8',
      );
      const violations = findUndefinedCssVars(tempDir);
      expect(violations).toHaveLength(1);
      expect(violations[0].varName).toBe('--missing-surface');
      expect(violations[0].line).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('controls.css .button-shortcut uses --tertiary instead of opacity graying', () => {
    const controlsCss = readFileSync(
      new URL('../styles/controls.css', import.meta.url),
      'utf8',
    );
    const shortcutBlock =
      controlsCss.match(/\.button-shortcut\s*\{[^}]*\}/)?.[0] ?? '';
    expect(shortcutBlock).toContain('color: var(--tertiary)');
    expect(shortcutBlock).not.toContain('opacity');
  });
});
