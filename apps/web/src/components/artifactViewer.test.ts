import type {
  ArtifactEscapeAction,
  ArtifactPageInset,
  ArtifactValidationResult,
} from './ArtifactViewerDrawer.tsx';

type NodeTestFn = (name: string, fn: () => void | Promise<void>) => void;
type NodeAssertStrict = {
  equal(actual: unknown, expected: unknown, message?: string): void;
  notEqual(actual: unknown, expected: unknown, message?: string): void;
  ok(value: unknown, message?: string): void;
  match(value: string, regExp: RegExp, message?: string): void;
};

interface ArtifactModuleExports {
  MAX_ARTIFACT_HTML_BYTES: number;
  ARTIFACT_SANDBOX_ATTR: string;
  ARTIFACT_FOLLOWUP_MAX_WIDTH_PX: number;
  ARTIFACT_LINK_GESTURE_WINDOW_MS: number;
  validateArtifactHtml: (html: string, maxBytes?: number) => ArtifactValidationResult;
  shouldNotifyArtifactReload: (params: {
    notify?: boolean;
    revision: number;
    previousRevision?: number;
  }) => boolean;
  resolveArtifactEscapeAction: (state: {
    drawerOpen: boolean;
    followUpOpen: boolean;
    isComposing?: boolean;
    keyCode?: number;
    defaultPrevented?: boolean;
  }) => ArtifactEscapeAction;
  isAllowedExternalLink: (rawUrl: string, gestureAgeMs: number) => boolean;
  rewriteViewportUnitsInCss: (cssText: string) => string;
  buildArtifactPageInsetScript: (initialInset: ArtifactPageInset) => string;
  injectArtifactPageInset: (html: string, inset: ArtifactPageInset) => string;
}

const NODE_TEST_SPECIFIER = 'node:test';
const NODE_ASSERT_SPECIFIER = 'node:assert/strict';
const NODE_FS_SPECIFIER = 'node:fs';
const NODE_PATH_SPECIFIER = 'node:path';
const NODE_URL_SPECIFIER = 'node:url';
const NODE_MODULE_SPECIFIER = 'node:module';
const NODE_VM_SPECIFIER = 'node:vm';

const { default: test } = (await import(NODE_TEST_SPECIFIER)) as { default: NodeTestFn };
const { default: assert } = (await import(NODE_ASSERT_SPECIFIER)) as { default: NodeAssertStrict };
const fs = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(p: string, enc: 'utf8'): string;
};
const path = (await import(NODE_PATH_SPECIFIER)) as {
  dirname(p: string): string;
  resolve(...parts: string[]): string;
};
const urlMod = (await import(NODE_URL_SPECIFIER)) as {
  fileURLToPath(u: string): string;
  pathToFileURL(p: string): URL;
};
const moduleMod = (await import(NODE_MODULE_SPECIFIER)) as {
  createRequire(u: string): (spec: string) => unknown;
  registerHooks(hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      next: (s: string, c: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
    load?: (
      url: string,
      context: { format?: string },
      next: (u: string, c: { format?: string }) => { format: string; source: string | Uint8Array; shortCircuit?: boolean },
    ) => { format: string; source: string | Uint8Array; shortCircuit?: boolean };
  }): void;
};
const vmMod = (await import(NODE_VM_SPECIFIER)) as {
  runInNewContext(code: string, sandbox: Record<string, unknown>): unknown;
};

const currentDir = path.dirname(urlMod.fileURLToPath(import.meta.url));
const drawerPath = path.resolve(currentDir, 'ArtifactViewerDrawer.tsx');
const webRoot = path.resolve(currentDir, '../..');
const repoRoot = path.resolve(webRoot, '../..');
const req = moduleMod.createRequire(urlMod.pathToFileURL(path.resolve(webRoot, 'package.json')).href);
const ts = req('typescript') as {
  transpileModule(
    input: string,
    opts: { compilerOptions: Record<string, unknown> },
  ): { outputText: string };
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
  JsxEmit: { ReactJSX: number };
};

const STUB_PREFIX = 'fdbase-stub:';
moduleMod.registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.endsWith('.css') ||
      specifier === 'react' ||
      specifier === 'react/jsx-runtime' ||
      specifier === 'lucide-react' ||
      specifier === '../primitives'
    ) {
      return { url: `${STUB_PREFIX}${specifier}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith(STUB_PREFIX)) {
      const target = url.slice(STUB_PREFIX.length);
      if (target.endsWith('.css')) {
        return { format: 'module', source: 'export default {};', shortCircuit: true };
      }
      if (target === 'react/jsx-runtime') {
        return {
          format: 'module',
          source: 'export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol("Fragment");',
          shortCircuit: true,
        };
      }
      if (target === 'react') {
        return {
          format: 'module',
          source: 'export const useCallback = (f) => f; export const useEffect = () => {}; export const useMemo = (f) => f(); export const useRef = (v) => ({ current: v }); export const useState = (v) => [v, () => {}];',
          shortCircuit: true,
        };
      }
      if (target === 'lucide-react') {
        return {
          format: 'module',
          source: 'export const BookmarkPlus = () => null; export const Check = () => null; export const MessageSquarePlus = () => null; export const SendHorizontal = () => null; export const ShieldAlert = () => null; export const X = () => null;',
          shortCircuit: true,
        };
      }
      if (target === '../primitives') {
        return {
          format: 'module',
          source: 'export const Sheet = () => null;',
          shortCircuit: true,
        };
      }
    }
    if (url.endsWith('.tsx')) {
      const filePath = urlMod.fileURLToPath(url);
      const raw = fs.readFileSync(filePath, 'utf8');
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: 'module', source: transpiled.outputText, shortCircuit: true };
    }
    return next(url, context);
  },
});

const drawerMod = (await import(urlMod.pathToFileURL(drawerPath).href)) as ArtifactModuleExports;

test('enforces exact 5 MiB UTF-8 byte ceiling and strict opaque-origin sandbox policy', () => {
  assert.equal(drawerMod.MAX_ARTIFACT_HTML_BYTES, 5 * 1024 * 1024);
  assert.equal(drawerMod.ARTIFACT_FOLLOWUP_MAX_WIDTH_PX, 480);

  // Sandbox must never allow same-origin, top-navigation, or unsolicited downloads
  assert.equal(drawerMod.ARTIFACT_SANDBOX_ATTR.includes('allow-scripts'), true);
  assert.equal(drawerMod.ARTIFACT_SANDBOX_ATTR.includes('allow-same-origin'), false);
  assert.equal(drawerMod.ARTIFACT_SANDBOX_ATTR.includes('allow-top-navigation'), false);
  assert.equal(drawerMod.ARTIFACT_SANDBOX_ATTR.includes('allow-downloads'), false);

  // Empty HTML rejected
  assert.equal(drawerMod.validateArtifactHtml('   ').ok, false);

  // Exact 5 MiB boundary passes
  const exactFiveMiB = 'a'.repeat(drawerMod.MAX_ARTIFACT_HTML_BYTES);
  const okExact = drawerMod.validateArtifactHtml(exactFiveMiB);
  assert.equal(okExact.ok, true);
  assert.equal(okExact.byteLength, 5 * 1024 * 1024);

  // 5 MiB + 1 byte fails cleanly
  const overAscii = `${exactFiveMiB}b`;
  const failAscii = drawerMod.validateArtifactHtml(overAscii);
  assert.equal(failAscii.ok, false);
  if (!failAscii.ok) {
    assert.equal(failAscii.reason, 'size_exceeded');
  }

  // Multi-byte CJK UTF-8 accounting: 3 bytes per char must trigger ceiling before 5M chars
  const cjkOver = '测'.repeat(Math.ceil((5 * 1024 * 1024) / 3) + 1);
  const failCjk = drawerMod.validateArtifactHtml(cjkOver);
  assert.equal(failCjk.ok, false);
  if (!failCjk.ok) {
    assert.equal(failCjk.reason, 'size_exceeded');
  }
});

test('rewrites vh/dvh/svh/lvh to var(--vh) while preserving quoted strings and SVG Data URIs across all 25 contract fixtures', () => {
  const fixturePath = path.resolve(repoRoot, 'docs/contracts/fixtures/artifact-pages.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
    cases: Array<{ id: string; feature: string; css: string; expectLastVisible: boolean }>;
  };

  assert.equal(fixture.cases.length, 25);

  for (const item of fixture.cases) {
    const rewritten = drawerMod.rewriteViewportUnitsInCss(item.css);
    if (item.id === 'data-uri-svg-with-vh-text') {
      assert.equal(rewritten, item.css, 'SVG Data URI containing 100vh must remain byte-identical');
    } else if (item.id === 'css-content-quoted-vh') {
      assert.equal(rewritten, item.css, 'Quoted content string containing 100vh must remain byte-identical');
    } else if (/(?:d|l|s)?vh\b/i.test(item.css)) {
      assert.match(rewritten, /var\(--vh,\s*1vh\)/, `Case ${item.id} must rewrite viewport height unit to var(--vh)`);
    }
  }

  // Nested calc(100vh - 56px) must NOT produce invalid nested calc(calc(...))
  const calcOut = drawerMod.rewriteViewportUnitsInCss('.panel{height:calc(100vh - 56px)}');
  assert.equal(calcOut, '.panel{height:calc((100 * var(--vh, 1vh)) - 56px)}');

  // HTML injection rewrites inline <style> and embeds runtime script before </head>
  const html =
    '<!doctype html><html><head><style>body{height:100vh}#last{position:fixed;bottom:0;height:48px}</style></head><body><button id="last">OK</button></body></html>';
  const injected = drawerMod.injectArtifactPageInset(html, { top: 0, bottom: 84 });
  assert.equal(injected.includes('calc(100 * var(--vh, 1vh))'), true);
  assert.equal(injected.includes('data-fdbase-artifact-inset="1"'), true);
  assert.ok(injected.indexOf('data-fdbase-artifact-inset="1"') < injected.indexOf('</head>'));
});

test('artifactPageInset runtime script updates --vh and shifts fixed bottom: 0 bars without drift or transition jank', () => {
  const cssVars = new Map<string, string>();
  const styleNode = {
    textContent: 'body{height:100vh}#last{position:fixed;bottom:0;transition:bottom 200ms ease}',
    attrs: new Map<string, string>(),
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
  };
  const fixedBottomBar = {
    id: 'last',
    dataset: {} as Record<string, string>,
    style: {
      bottom: '8px',
      top: '',
      transition: 'bottom 200ms ease',
    },
    shadowRoot: null,
  };

  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const docElStyle = {
    scrollPaddingTop: '',
    scrollPaddingBottom: '',
    setProperty(k: string, v: string) {
      cssVars.set(k, v);
    },
  };

  const sandbox: Record<string, unknown> = {
    Date,
    Number,
    Math,
    Array,
    parseFloat,
    window: {
      innerHeight: 800,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      getComputedStyle(el: unknown) {
        if (el === fixedBottomBar) {
          return {
            position: 'fixed',
            bottom: fixedBottomBar.style.bottom || '0px',
            top: 'auto',
          };
        }
        return { position: 'static', bottom: 'auto', top: 'auto' };
      },
    },
    document: {
      readyState: 'complete',
      documentElement: { style: docElStyle },
      body: { style: { paddingBottom: '' } },
      adoptedStyleSheets: [],
      querySelectorAll(selector: string) {
        if (selector === 'style') return [styleNode];
        if (selector === '*') return [fixedBottomBar];
        return [];
      },
    },
  };
  sandbox.globalThis = sandbox;

  const scriptCode = drawerMod.buildArtifactPageInsetScript({ top: 0, bottom: 84 });
  vmMod.runInNewContext(scriptCode, sandbox);

  // Initial inset (bottom = 84): --vh = (800 - 84)/100 = 7.16px; #last bottom = 8 + 84 = 92px
  assert.equal(cssVars.get('--vh'), '7.16px');
  assert.equal(fixedBottomBar.style.bottom, '92px');
  assert.equal(fixedBottomBar.style.transition, 'bottom 200ms ease');
  assert.equal(styleNode.textContent.includes('calc(100 * var(--vh, 1vh))'), true);

  // Recomputing via postMessage (collapse to bottom = 16) restores original 8px first -> 8 + 16 = 24px (zero drift!)
  const messageHandlers = listeners.get('message') ?? [];
  assert.ok(messageHandlers.length > 0);
  for (const fn of messageHandlers) {
    fn({ data: { type: 'fdbase:artifact-inset', top: 0, bottom: 16 } });
  }
  assert.equal(cssVars.get('--vh'), '7.84px');
  assert.equal(fixedBottomBar.style.bottom, '24px');

  // Re-expanding back to 84 returns deterministically to 92px (never accumulates to 108px!)
  for (const fn of messageHandlers) {
    fn({ data: { type: 'fdbase:artifact-inset', top: 0, bottom: 84 } });
  }
  assert.equal(fixedBottomBar.style.bottom, '92px');
});

test('two-stage Esc collapses follow-up input before closing drawer and guards CJK IME', () => {
  // IME composing must be ignored
  assert.equal(
    drawerMod.resolveArtifactEscapeAction({
      drawerOpen: true,
      followUpOpen: true,
      isComposing: true,
    }),
    'ignore',
  );
  assert.equal(
    drawerMod.resolveArtifactEscapeAction({
      drawerOpen: true,
      followUpOpen: false,
      keyCode: 229,
    }),
    'ignore',
  );

  // Stage 1: follow-up open -> collapse follow-up only
  assert.equal(
    drawerMod.resolveArtifactEscapeAction({
      drawerOpen: true,
      followUpOpen: true,
    }),
    'collapse_followup',
  );

  // Stage 2: follow-up already collapsed -> close drawer
  assert.equal(
    drawerMod.resolveArtifactEscapeAction({
      drawerOpen: true,
      followUpOpen: false,
    }),
    'close_drawer',
  );

  // Closed drawer ignores Esc
  assert.equal(
    drawerMod.resolveArtifactEscapeAction({
      drawerOpen: false,
      followUpOpen: false,
    }),
    'ignore',
  );
});

test('hot-reloads silently when notify is false and gates external links to 1s real user gestures', () => {
  assert.equal(
    drawerMod.shouldNotifyArtifactReload({ notify: false, revision: 2, previousRevision: 1 }),
    false,
  );
  assert.equal(
    drawerMod.shouldNotifyArtifactReload({ revision: 3, previousRevision: 2 }),
    false,
  );
  assert.equal(
    drawerMod.shouldNotifyArtifactReload({ notify: true, revision: 3, previousRevision: 2 }),
    true,
  );
  assert.equal(
    drawerMod.shouldNotifyArtifactReload({ notify: true, revision: 2, previousRevision: 2 }),
    false,
  );

  // External link protocol + 1s gesture gate
  assert.equal(drawerMod.isAllowedExternalLink('https://fdbase.dev/docs', 250), true);
  assert.equal(drawerMod.isAllowedExternalLink('http://example.com', 1000), true);
  assert.equal(drawerMod.isAllowedExternalLink('mailto:team@fdbase.dev', 0), true);
  assert.equal(drawerMod.isAllowedExternalLink('https://fdbase.dev/docs', 1001), false);
  assert.equal(drawerMod.isAllowedExternalLink('javascript:alert(1)', 10), false);
  assert.equal(drawerMod.isAllowedExternalLink('file:///etc/passwd', 10), false);
});
