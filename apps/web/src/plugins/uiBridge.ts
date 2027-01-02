import {
  assembleFdbpkgBundleHtml, createUiBridgeHost as createCoreUiBridgeHost,
  renderArtifactToSandboxHtml, sanitizeThemeTokens, wrapSandboxHtmlDocument,
  type CreateUiBridgeHostOptions as CoreCreateUiBridgeHostOptions,
  type FdbpkgUiBundle, type SandboxArtifactDocument, type SandboxArtifactFallback,
  type SandboxArtifactVersion, type UiBridgeHostHandle, type UiBridgeThemeTokens,
} from '@fdbase/ui-bridge';

export * from '@fdbase/ui-bridge';
export { createUiBridgeHost as createCoreUiBridgeHost } from '@fdbase/ui-bridge';

const CUSTOM_TONE_VARS: readonly string[] = [
  '--field', '--field-strong', '--code-background', '--attention', '--danger', '--added', '--radius-s', '--radius-m',
];

export function resolveToneThemeTokens(): UiBridgeThemeTokens {
  const root = document.documentElement;
  const styles = window.getComputedStyle(root);
  const readVar = (name: string, fallbackName?: string): string => {
    const primary = styles.getPropertyValue(name).trim();
    if (primary) return primary;
    if (fallbackName) {
      return styles.getPropertyValue(fallbackName).trim();
    }
    return '';
  };

  const explicitTheme = root.dataset.theme;
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolvedTheme: 'light' | 'dark' =
    explicitTheme === 'dark'
      ? 'dark'
      : explicitTheme === 'light'
        ? 'light'
        : prefersDark
          ? 'dark'
          : 'light';

  const customTokens: Record<string, string> = {};
  for (const varName of CUSTOM_TONE_VARS) {
    const val = readVar(varName);
    if (val) customTokens[varName] = val;
  }

  return sanitizeThemeTokens({
    '--bg': readVar('--background'),
    '--surface': readVar('--surface'),
    '--ink': readVar('--text'),
    '--ink-muted': readVar('--secondary'),
    '--border': readVar('--border'),
    '--accent': readVar('--accent-fill', '--accent'),
    resolvedTheme,
    customTokens,
  });
}

export interface CreateUiBridgeHostOptions
  extends Omit<CoreCreateUiBridgeHostOptions, 'iframe' | 'messageHub' | 'getThemeTokens'> {
  iframe: HTMLIFrameElement;
  getThemeTokens?: () => UiBridgeThemeTokens;
}

export function createUiBridgeHost(options: CreateUiBridgeHostOptions): UiBridgeHostHandle {
  return createCoreUiBridgeHost({
    ...options,
    iframe: options.iframe,
    messageHub: window,
    getThemeTokens: options.getThemeTokens ?? resolveToneThemeTokens,
  });
}

export interface PreparedSandboxCanvasDocument {
  modeLabel: string; srcDoc: string; csp: string; warnings: string[];
  activeVersion?: SandboxArtifactVersion; fallback?: SandboxArtifactFallback;
}

export function prepareSandboxCanvasDocument(input: {
  title: string; srcDoc?: string; bundle?: FdbpkgUiBundle;
  artifact?: SandboxArtifactDocument; selectedVersion?: number; initialTheme?: UiBridgeThemeTokens;
}): PreparedSandboxCanvasDocument {
  const { title, srcDoc, bundle, artifact, selectedVersion, initialTheme } = input;
  if (artifact) {
    const r = renderArtifactToSandboxHtml(artifact, { version: selectedVersion, title, initialTheme });
    return { modeLabel: `${r.version.kind.toUpperCase()} · v${r.version.version}`, srcDoc: r.srcDoc, csp: r.csp, warnings: r.warnings, activeVersion: r.version, fallback: r.fallback };
  }
  if (bundle) {
    const a = assembleFdbpkgBundleHtml(bundle, { title: bundle.title ?? title, initialTheme });
    const fallback: SandboxArtifactFallback | undefined = bundle.fallbackMarkdown || bundle.summary ? {
      artifactId: `${bundle.pluginId}-ui`, pluginId: bundle.pluginId, title: bundle.title ?? title, kind: 'html',
      version: 1, versionLabel: bundle.version ? `v${bundle.version}` : 'v1', totalVersions: 1,
      summary: bundle.summary ?? `${bundle.pluginId} .fdbpkg ui/ bundle`,
      markdown: bundle.fallbackMarkdown ?? `### ${bundle.title ?? title}\n\n${bundle.summary ?? ''}`,
      createdAt: '', previewPolicy: 'zero-webview-markdown-fallback',
    } : undefined;
    return { modeLabel: '.fdbpkg ui/', srcDoc: a.srcDoc, csp: a.csp, warnings: a.warnings, fallback };
  }
  const w = wrapSandboxHtmlDocument(srcDoc ?? '', { title, initialTheme, injectBridgeRuntime: false });
  return { modeLabel: 'srcDoc', srcDoc: w.srcDoc, csp: w.csp, warnings: w.warnings };
}

export function triggerSafeSandboxHtmlDownload(title: string, html: string): void {
  const safeName = title.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '') || 'fdbase-sandbox-artifact';
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = `${safeName}.html`; anchor.rel = 'noopener noreferrer'; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
