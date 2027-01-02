import { describe, expect, it, vi } from 'vitest';
import {
  assembleFdbpkgBundleHtml,
  assertCspHasNoExternalLinks,
  assertSafeSandboxAttribute,
  buildArtifactFallback,
  buildStrictCspHeader,
  createUiBridgeHost,
  DEFAULT_STRICT_CSP,
  normalizeBundleAssetPath,
  renderArtifactToSandboxHtml,
  SANDBOX_IFRAME_ATTRIBUTE,
  sanitizeSvgMarkup,
  sanitizeThemeTokens,
  selectArtifactVersion,
  UI_BRIDGE_ERROR_FORBIDDEN,
  UI_BRIDGE_ERROR_INVALID_PARAMS,
  UI_BRIDGE_ERROR_METHOD_NOT_FOUND,
  UI_BRIDGE_PROTOCOL_VERSION,
  UiBridgeSecurityError,
  wrapSandboxHtmlDocument,
} from './index';
import type {
  BridgeIframeElementLike,
  BridgeMessageEventLike,
  BridgeMessageHubLike,
  FdbpkgUiBundle,
  SandboxArtifactDocument,
  UiBridgeAuditEntry,
  UiBridgeThemeTokens,
} from './index';

function createMockHarness(sandboxAttr = SANDBOX_IFRAME_ATTRIBUTE) {
  const listeners = new Set<(event: BridgeMessageEventLike) => void>();
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];

  const contentWindow = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({ message, targetOrigin });
    },
  };

  const iframe: BridgeIframeElementLike = {
    contentWindow,
    getAttribute(name: string) {
      return name === 'sandbox' ? sandboxAttr : null;
    },
    sandbox: { value: sandboxAttr },
  };

  const messageHub: BridgeMessageHubLike = {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };

  const dispatch = (event: BridgeMessageEventLike) => {
    for (const fn of listeners) {
      fn(event);
    }
  };

  return { iframe, contentWindow, messageHub, posted, dispatch };
}

const LIGHT_THEME: UiBridgeThemeTokens = {
  '--bg': '#ffffff',
  '--surface': '#f5f6f8',
  '--ink': '#15171c',
  '--ink-muted': '#4c515c',
  '--border': 'rgba(21, 23, 28, 0.09)',
  '--accent': '#15171c',
  resolvedTheme: 'light',
  customTokens: {
    '--chart-series-1': '#0066dd',
  },
};

const DARK_THEME: UiBridgeThemeTokens = {
  '--bg': '#070708',
  '--surface': '#15151a',
  '--ink': '#f2f2f5',
  '--ink-muted': '#b4b4bc',
  '--border': 'rgba(255, 255, 255, 0.08)',
  '--accent': '#4099ff',
  resolvedTheme: 'dark',
  customTokens: {
    '--chart-series-1': '#4099ff',
  },
};

describe('@fdbase/ui-bridge G2 security invariants', () => {
  it('enforces sandbox="allow-scripts" and strictly rejects allow-same-origin', () => {
    expect(assertSafeSandboxAttribute('allow-scripts')).toBe('allow-scripts');
    expect(assertSafeSandboxAttribute({ value: ' allow-scripts ' })).toBe(
      'allow-scripts',
    );

    for (const forbidden of [
      'allow-scripts allow-same-origin',
      'allow-same-origin',
      'ALLOW-SAME-ORIGIN allow-scripts',
    ]) {
      expect(() => assertSafeSandboxAttribute(forbidden)).toThrow(
        UiBridgeSecurityError,
      );
      try {
        assertSafeSandboxAttribute(forbidden);
      } catch (err) {
        expect((err as UiBridgeSecurityError).code).toBe(
          'FORBIDDEN_SANDBOX_SAME_ORIGIN',
        );
      }
    }

    expect(() =>
      assertSafeSandboxAttribute('allow-scripts allow-top-navigation'),
    ).toThrow(UiBridgeSecurityError);
    expect(() => assertSafeSandboxAttribute('')).toThrow(UiBridgeSecurityError);
    expect(() => assertSafeSandboxAttribute(null)).toThrow(
      UiBridgeSecurityError,
    );
  });

  it('refuses to construct createUiBridgeHost when iframe has allow-same-origin', () => {
    const harness = createMockHarness('allow-scripts allow-same-origin');
    expect(() =>
      createUiBridgeHost({
        iframe: harness.iframe,
        messageHub: harness.messageHub,
        context: {
          spaceId: 'sp-1',
          sourceUri: 'fdb://sp-1/file/doc-1',
          pluginId: 'ext.evil',
          slot: 'file_renderer',
        },
        getThemeTokens: () => LIGHT_THEME,
        onProposeWrite: vi.fn(),
      }),
    ).toThrow(/allow-same-origin/);
  });

  it('builds exact zero-external-link CSP and rejects unsafe directives', () => {
    expect(buildStrictCspHeader()).toBe(DEFAULT_STRICT_CSP);
    expect(
      buildStrictCspHeader({
        allowBlobImages: false,
        allowDataMedia: true,
        allowInlineScripts: false,
      }),
    ).toBe(
      "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; media-src data:; frame-ancestors 'none'",
    );

    expect(() =>
      buildStrictCspHeader({
        // Runtime defense against untrusted casts smuggling external origins
        extraImgSources: ['https://evil.example' as 'data:'],
      }),
    ).toThrow(UiBridgeSecurityError);

    expect(() =>
      assertCspHasNoExternalLinks(
        "default-src 'none'; script-src 'unsafe-inline' https://cdn.evil.test; connect-src 'none'; frame-ancestors 'none'",
      ),
    ).toThrow(UiBridgeSecurityError);

    expect(() =>
      assertCspHasNoExternalLinks(
        "default-src *; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'none'",
      ),
    ).toThrow(UiBridgeSecurityError);

    expect(() =>
      assertCspHasNoExternalLinks(
        "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none'; frame-ancestors 'none'",
      ),
    ).toThrow(UiBridgeSecurityError);

    expect(() =>
      assertCspHasNoExternalLinks(
        "default-src 'none'; script-src 'self'; connect-src 'none'; frame-ancestors 'none'",
      ),
    ).toThrow(UiBridgeSecurityError);

    expect(() =>
      assertCspHasNoExternalLinks(
        "default-src 'none'; img-src cdn.evil.test; connect-src 'none'; frame-ancestors 'none'",
      ),
    ).toThrow(UiBridgeSecurityError);
  });

  it('strips guest CSP overrides, external tags, and escapes XSS </script> breakouts', () => {
    const hostileHtml = `<!doctype html>
<html>
<head>
  <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'" />
  <base href="https://evil.example/" />
  <script src="https://evil.example/steal.js"></script>
  <link rel="stylesheet" href="https://evil.example/leak.css" />
</head>
<body><p>Hello</p></body>
</html>`;

    const wrapped = wrapSandboxHtmlDocument(hostileHtml, {
      channelId: 'ch-</script><script>alert(1)</script>',
      initialTheme: {
        ...LIGHT_THEME,
        '--bg': 'red; } </style><script>alert(2)</script>',
        customTokens: {
          '--good-token': '#123456',
          '--bad-url': 'url(https://evil.example/track.png)',
          'not-a-var': '12px',
        },
      },
    });

    expect(wrapped.sandbox).toBe('allow-scripts');
    expect(wrapped.csp).toBe(DEFAULT_STRICT_CSP);
    expect(wrapped.srcDoc).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${DEFAULT_STRICT_CSP.replace(/'/g, '&#39;')}" />`,
    );
    expect(wrapped.srcDoc).not.toContain('default-src *');
    expect(wrapped.srcDoc).not.toContain('https://evil.example/steal.js');
    expect(wrapped.srcDoc).not.toContain('https://evil.example/leak.css');
    expect(wrapped.srcDoc).not.toContain('<base ');
    // Ensure XSS script breakout sequence is escaped inside runtime bootstrap
    expect(wrapped.srcDoc).not.toContain('<script>alert(1)</script>');
    expect(wrapped.srcDoc).not.toContain('<script>alert(2)</script>');
    expect(wrapped.srcDoc).not.toContain('url(https://evil.example/track.png)');
    expect(wrapped.srcDoc).toContain('--good-token: #123456;');
    expect(wrapped.warnings.length).toBeGreaterThanOrEqual(4);
  });

  it('sanitizes SVG artifacts against XSS scripts, handlers, foreignObject, and external links', () => {
    const hostileSvg = `<svg viewBox="0 0 100 100" onload="alert(1)">
      <script>alert('xss')</script>
      <foreignObject width="100" height="100"><body><img src=x onerror=alert(2)></body></foreignObject>
      <image xlink:href="https://evil.example/pixel.png" width="10" height="10" />
      <a href="javascript:alert(3)"><rect width="40" height="40" onclick="steal()" /></a>
      <text x="10" y="20">Safe Metric</text>
    </svg>`;

    const { svg, warnings } = sanitizeSvgMarkup(hostileSvg);
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toMatch(/<foreignObject/i);
    expect(svg).not.toMatch(/\bonload=/i);
    expect(svg).not.toMatch(/\bonclick=/i);
    expect(svg).not.toMatch(/javascript:/i);
    expect(svg).not.toContain('https://evil.example/pixel.png');
    expect(svg).toContain('Safe Metric');
    expect(warnings.length).toBeGreaterThanOrEqual(4);
  });
});

describe('@fdbase/ui-bridge .fdbpkg ui/ bundle assembler & multi-version artifacts', () => {
  it('assembles a multi-file .fdbpkg ui/ bundle and blocks traversal/external refs', () => {
    const bundle: FdbpkgUiBundle = {
      pluginId: 'ext.provenance-canvas',
      version: '1.2.0',
      title: 'Provenance Canvas',
      entry: 'index.html',
      files: {
        'index.html': `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./styles/app.css" />
  <link rel="stylesheet" href="https://cdn.evil.test/hack.css" />
</head>
<body>
  <div id="root">Bundle Ready</div>
  <script src="./scripts/main.js"></script>
  <script src="https://cdn.evil.test/hack.js"></script>
</body>
</html>`,
        'styles/app.css': 'body { color: var(--ink); } /* </style><script>x</script> */',
        'scripts/main.js': 'const tag = "</script>"; console.log(tag);',
      },
    };

    const result = assembleFdbpkgBundleHtml(bundle, {
      initialTheme: LIGHT_THEME,
    });

    expect(result.sandbox).toBe('allow-scripts');
    expect(result.srcDoc).toContain('data-fdbpkg-asset="styles/app.css"');
    expect(result.srcDoc).toContain('data-fdbpkg-asset="scripts/main.js"');
    expect(result.srcDoc).toContain('<\\/style>');
    expect(result.srcDoc).toContain('<\\/script>');
    expect(result.srcDoc).not.toContain('cdn.evil.test');
    expect(result.warnings.some((w) => w.includes('cdn.evil.test/hack.css'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('cdn.evil.test/hack.js'))).toBe(true);

    // Negative traversal assertions
    expect(() => normalizeBundleAssetPath('../secrets.json')).toThrow(
      UiBridgeSecurityError,
    );
    expect(() => normalizeBundleAssetPath('/etc/passwd')).toThrow(
      UiBridgeSecurityError,
    );
    expect(() => normalizeBundleAssetPath('scripts\\evil.js')).toThrow(
      UiBridgeSecurityError,
    );
    expect(() => normalizeBundleAssetPath('https://evil.example/a.js')).toThrow(
      UiBridgeSecurityError,
    );
    expect(() =>
      assembleFdbpkgBundleHtml({
        pluginId: 'ext.bad',
        files: { '../escape.html': '<p>no</p>' },
      }),
    ).toThrow(UiBridgeSecurityError);
  });

  it('switches multi-version HTML/SVG artifacts and builds zero-WebView fallback metadata', () => {
    const artifact: SandboxArtifactDocument = {
      artifactId: 'art-grill-q4',
      pluginId: 'fdbase.grill',
      title: 'Q4 访谈洞察画布',
      activeVersion: 2,
      versions: [
        {
          version: 1,
          label: 'v1 · 主题分布图 (SVG)',
          kind: 'svg',
          createdAt: '2027-01-01T10:00:00Z',
          changeNote: '初版 SVG 主题分布可视化',
          summary: '共聚类 4 个核心议题，交付效率占比 42%。',
          content: '<svg viewBox="0 0 240 80"><rect width="120" height="20" /><text x="4" y="14">Efficiency 42%</text></svg>',
        },
        {
          version: 2,
          label: 'v2 · 交互式交叉透视 (HTML)',
          kind: 'html',
          createdAt: '2027-01-02T08:00:00Z',
          changeNote: '升级为可筛选的交互式分析画布',
          summary: '新增部门交叉维度与 HITL 回写提案按钮。',
          fallbackMarkdown: '### Q4 访谈洞察 (v2)\n\n- 交付效率：42%\n- 协作成本：31%',
          content: '<div><h1>Q4 Insights v2</h1></div>',
        },
      ],
    };

    expect(selectArtifactVersion(artifact).version).toBe(2);
    expect(selectArtifactVersion(artifact, 1).kind).toBe('svg');

    const v1Rendered = renderArtifactToSandboxHtml(artifact, { version: 1 });
    expect(v1Rendered.version.version).toBe(1);
    expect(v1Rendered.srcDoc).toContain('fdb-svg-stage');
    expect(v1Rendered.srcDoc).toContain('Efficiency 42%');
    expect(v1Rendered.fallback.previewPolicy).toBe('zero-webview-markdown-fallback');
    expect(v1Rendered.fallback.totalVersions).toBe(2);
    expect(v1Rendered.fallback.markdown).toContain('初版 SVG 主题分布可视化');

    const v2Rendered = renderArtifactToSandboxHtml(artifact, { version: 2 });
    expect(v2Rendered.version.version).toBe(2);
    expect(v2Rendered.srcDoc).toContain('Q4 Insights v2');
    expect(v2Rendered.fallback.markdown).toContain('交付效率：42%');

    const fallbackOnly = buildArtifactFallback(artifact, 2);
    expect(fallbackOnly.versionLabel).toBe('v2 · 交互式交叉透视 (HTML)');
  });
});

describe('@fdbase/ui-bridge host postMessage protocol & negative tests', () => {
  it('rejects forged postMessage sources and non-null origins', async () => {
    const harness = createMockHarness();
    const audit: UiBridgeAuditEntry[] = [];
    const onProposeWrite = vi.fn();

    const host = createUiBridgeHost({
      iframe: harness.iframe,
      messageHub: harness.messageHub,
      context: {
        spaceId: 'sp-1',
        sourceUri: 'fdb://sp-1/file/doc-1',
        pluginId: 'ext.provenance-canvas',
        slot: 'file_renderer',
      },
      getThemeTokens: () => LIGHT_THEME,
      onProposeWrite,
      onAuditEvent: (entry) => audit.push(entry),
    });

    // Forged source (another window object)
    harness.dispatch({
      source: { fake: true },
      origin: 'null',
      data: { jsonrpc: '2.0', id: 'forged-1', method: 'theme.get' },
    });
    expect(harness.posted).toHaveLength(0);

    // Forged non-opaque origin (even if source matches!)
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'https://evil.example',
      data: { jsonrpc: '2.0', id: 'forged-2', method: 'theme.get' },
    });
    expect(harness.posted).toHaveLength(0);
    expect(audit.some((e) => e.method === 'bridge.origin' && e.status === 'forbidden')).toBe(true);

    // Forbidden methods blocked with -32003
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: { jsonrpc: '2.0', id: 'bad-1', method: 'vault.read', params: { key: 'API_KEY' } },
    });
    await Promise.resolve();
    expect(harness.posted).toHaveLength(1);
    expect(harness.posted[0].message).toMatchObject({
      jsonrpc: '2.0',
      id: 'bad-1',
      error: { code: UI_BRIDGE_ERROR_FORBIDDEN },
    });

    // Unknown method returns -32601
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: { jsonrpc: '2.0', id: 'unknown-1', method: 'does.not.exist' },
    });
    await Promise.resolve();
    expect(harness.posted[1].message).toMatchObject({
      jsonrpc: '2.0',
      id: 'unknown-1',
      error: { code: UI_BRIDGE_ERROR_METHOD_NOT_FOUND },
    });

    expect(onProposeWrite).not.toHaveBeenCalled();
    host.destroy();
  });

  it('completes handshake, theme sync round-trip, typed actions, HITL forwarding, and height resize', async () => {
    const harness = createMockHarness();
    let currentTheme = LIGHT_THEME;
    const onHandshake = vi.fn();
    const onActionEmit = vi.fn(() => ({ handled: true }));
    const onProposeWrite = vi.fn();
    const onResize = vi.fn();

    const host = createUiBridgeHost({
      iframe: harness.iframe,
      messageHub: harness.messageHub,
      channelId: 'chan-42',
      context: {
        spaceId: 'sp-alpha',
        sourceUri: 'fdb://sp-alpha/file/report-q4',
        pluginId: 'fdbase.grill',
        slot: 'chat_artifact',
      },
      getThemeTokens: () => currentTheme,
      onHandshake,
      onActionEmit,
      onProposeWrite,
      onResize,
    });

    expect(host.isHandshakeComplete()).toBe(false);

    // 1. Handshake
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'h-1',
        method: 'bridge.hello',
        params: { guestVersion: '2.0', __channelId: 'chan-42' },
      },
    });
    await Promise.resolve();
    expect(host.isHandshakeComplete()).toBe(true);
    expect(onHandshake).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
        channelId: 'chan-42',
      }),
    );
    expect(harness.posted[0].message).toMatchObject({
      id: 'h-1',
      result: {
        protocolVersion: '2.0',
        theme: { resolvedTheme: 'light', '--bg': '#ffffff' },
      },
    });

    // 2. Live theme sync round-trip (light -> dark without reload)
    currentTheme = DARK_THEME;
    host.pushThemeUpdate();
    expect(harness.posted[1].message).toEqual({
      jsonrpc: '2.0',
      method: 'theme.updated',
      params: sanitizeThemeTokens(DARK_THEME),
    });

    // 3. Typed action emit
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'act-1',
        method: 'action.emit',
        params: {
          action: 'filter.select',
          payload: { segment: 'engineering' },
          __channelId: 'chan-42',
        },
      },
    });
    await Promise.resolve();
    expect(onActionEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'filter.select',
        payload: { segment: 'engineering' },
        pluginId: 'fdbase.grill',
      }),
    );

    // 4. action.emit with requiresApproval: true escalates to HITL
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'act-hitl',
        method: 'action.emit',
        params: {
          action: 'kb.writeSummary',
          requiresApproval: true,
          summary: 'Write summary page',
          payload: { pageTitle: 'Q4 Summary' },
          __channelId: 'chan-42',
        },
      },
    });
    await Promise.resolve();
    expect(onProposeWrite).toHaveBeenCalledTimes(1);
    expect(onProposeWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'kb.writeSummary',
        summary: 'Write summary page',
      }),
    );

    // 5. Height resize clamping & invalid height rejection
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'rs-1',
        method: 'ui.resize',
        params: { height: 5000, width: 640, __channelId: 'chan-42' },
      },
    });
    await Promise.resolve();
    expect(onResize).toHaveBeenCalledWith({ height: 2400, width: 640 });

    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'rs-bad',
        method: 'ui.resize',
        params: { height: -10, __channelId: 'chan-42' },
      },
    });
    await Promise.resolve();
    const lastReply = harness.posted[harness.posted.length - 1].message;
    expect(lastReply).toMatchObject({
      id: 'rs-bad',
      error: { code: UI_BRIDGE_ERROR_INVALID_PARAMS },
    });

    // 6. Channel mismatch rejected
    harness.dispatch({
      source: harness.contentWindow,
      origin: 'null',
      data: {
        jsonrpc: '2.0',
        id: 'bad-chan',
        method: 'theme.get',
        params: { __channelId: 'wrong-chan' },
      },
    });
    await Promise.resolve();
    expect(harness.posted[harness.posted.length - 1].message).toMatchObject({
      id: 'bad-chan',
      error: { code: UI_BRIDGE_ERROR_FORBIDDEN },
    });

    host.destroy();
  });
});
