import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DEMO_FDBPKG_UI_BUNDLE,
  DEMO_MULTI_VERSION_ARTIFACT,
  SANDBOX_BRIDGE_DEMO_SRCDOC,
} from '../components/extensions/sandboxDemos';
import { SandboxCanvasFrame } from './SandboxCanvasFrame';
import {
  DEFAULT_STRICT_CSP,
  prepareSandboxCanvasDocument,
  SANDBOX_IFRAME_ATTRIBUTE,
} from './uiBridge';

const TEST_CONTEXT = {
  spaceId: 'space-demo',
  sourceUri: 'fdb://space-demo/file/q4-analysis',
  pluginId: 'fdbase.grill',
  slot: 'file_renderer' as const,
};

describe('Web G2 SandboxCanvasFrame & @fdbase/ui-bridge integration', () => {
  it('renders .fdbpkg ui/ bundle with sandbox="allow-scripts" and inlined CSS/JS', () => {
    const html = renderToStaticMarkup(
      <SandboxCanvasFrame
        title="Provenance Bundle"
        bundle={DEMO_FDBPKG_UI_BUNDLE}
        context={{ ...TEST_CONTEXT, pluginId: DEMO_FDBPKG_UI_BUNDLE.pluginId }}
      />,
    );

    expect(html).toContain(`sandbox="${SANDBOX_IFRAME_ATTRIBUTE}"`);
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('.fdbpkg ui/');
    expect(html).toContain('styles/canvas.css');
    expect(html).toContain('scripts/app.js');
    expect(html).toContain('降级摘要');
    expect(html).toContain('安全导出');
  });

  it('renders multi-version HTML/SVG Artifact with version selector, change note, and fallback metadata', () => {
    const v1Prepared = prepareSandboxCanvasDocument({
      title: DEMO_MULTI_VERSION_ARTIFACT.title,
      artifact: DEMO_MULTI_VERSION_ARTIFACT,
      selectedVersion: 1,
    });
    expect(v1Prepared.modeLabel).toBe('SVG · v1');
    expect(v1Prepared.csp).toBe(DEFAULT_STRICT_CSP);
    expect(v1Prepared.srcDoc).toContain('fdb-svg-stage');
    expect(v1Prepared.srcDoc).toContain('交付效率');
    expect(v1Prepared.fallback?.markdown).toContain('42%');
    expect(v1Prepared.fallback?.previewPolicy).toBe(
      'zero-webview-markdown-fallback',
    );

    const v2Prepared = prepareSandboxCanvasDocument({
      title: DEMO_MULTI_VERSION_ARTIFACT.title,
      artifact: DEMO_MULTI_VERSION_ARTIFACT,
      selectedVersion: 2,
    });
    expect(v2Prepared.modeLabel).toBe('HTML · v2');
    expect(v2Prepared.srcDoc).toContain('v2 交互洞察画布');
    expect(v2Prepared.fallback?.markdown).toContain('审批响应 SLA');

    const renderedV2 = renderToStaticMarkup(
      <SandboxCanvasFrame
        title={DEMO_MULTI_VERSION_ARTIFACT.title}
        artifact={DEMO_MULTI_VERSION_ARTIFACT}
        initialVersion={2}
        context={TEST_CONTEXT}
      />,
    );
    expect(renderedV2).toContain('sandbox="allow-scripts"');
    expect(renderedV2).not.toContain('allow-same-origin');
    expect(renderedV2).toContain('HTML · v2');
    expect(renderedV2).toContain('选择 Artifact 版本');
    expect(renderedV2).toContain('v2 迭代');
    expect(renderedV2).toContain('共 2 版');

    const renderedV1 = renderToStaticMarkup(
      <SandboxCanvasFrame
        title={DEMO_MULTI_VERSION_ARTIFACT.title}
        artifact={DEMO_MULTI_VERSION_ARTIFACT}
        initialVersion={1}
        context={TEST_CONTEXT}
      />,
    );
    expect(renderedV1).toContain('SVG · v1');
    expect(renderedV1).toContain('v1 初版');
  });

  it('preserves existing legacy srcDoc demo view with strict CSP enforcement', () => {
    const prepared = prepareSandboxCanvasDocument({
      title: 'G2 Demo',
      srcDoc: SANDBOX_BRIDGE_DEMO_SRCDOC,
    });
    expect(prepared.modeLabel).toBe('srcDoc');
    expect(prepared.csp).toBe(DEFAULT_STRICT_CSP);
    expect(prepared.srcDoc).toContain("connect-src &#39;none&#39;");
    expect(prepared.srcDoc).toContain("frame-ancestors &#39;none&#39;");

    const html = renderToStaticMarkup(
      <SandboxCanvasFrame
        title="G2 Demo"
        srcDoc={SANDBOX_BRIDGE_DEMO_SRCDOC}
        context={{ ...TEST_CONTEXT, pluginId: 'ext.provenance-canvas' }}
      />,
    );

    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('srcDoc');
    expect(html).toContain('connect-src &amp;#39;none&amp;#39;');
    expect(html).toContain('frame-ancestors &amp;#39;none&amp;#39;');
  });
});
