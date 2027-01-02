import type { BridgeSandboxAttributeLike, SafeCspAssetScheme, UiBridgeCspOptions, UiBridgeThemeTokens } from './types';

export const SANDBOX_IFRAME_ATTRIBUTE = 'allow-scripts' as const;
export const DEFAULT_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'none'";

const ALLOWED_SANDBOX_TOKENS: ReadonlySet<string> = new Set([SANDBOX_IFRAME_ATTRIBUTE]);
const ALLOWED_SAFE_SCHEMES: ReadonlySet<string> = new Set<SafeCspAssetScheme>(['data:', 'blob:']);
const CSS_TOKEN_NAME_RE = /^--[a-zA-Z0-9_-]{1,64}$/;
const UNSAFE_CSS_VALUE_RE = /(?:url\s*\(|expression\s*\(|@import|javascript:|vbscript:|<\/style|<script|[\r\n\0;{}])/i;
const EXTERNAL_URL_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
const ALLOWED_CSP_TOKENS: Readonly<Record<string, ReadonlySet<string>>> = {
  'default-src': new Set(["'none'"]),
  'script-src': new Set(["'none'", "'unsafe-inline'"]),
  'style-src': new Set(["'none'", "'unsafe-inline'"]),
  'img-src': new Set(["'none'", 'data:', 'blob:']),
  'font-src': new Set(["'none'", 'data:', 'blob:']),
  'media-src': new Set(["'none'", 'data:', 'blob:']),
  'connect-src': new Set(["'none'"]),
  'frame-ancestors': new Set(["'none'"]),
};

export type UiBridgeSecurityErrorCode =
  | 'FORBIDDEN_SANDBOX_SAME_ORIGIN' | 'MISSING_ALLOW_SCRIPTS' | 'UNSAFE_SANDBOX_TOKEN'
  | 'UNSAFE_CSP_DIRECTIVE' | 'PATH_TRAVERSAL' | 'EXTERNAL_ASSET_FORBIDDEN'
  | 'MISSING_BUNDLE_ENTRY' | 'EMPTY_ARTIFACT_VERSIONS';

export class UiBridgeSecurityError extends Error {
  readonly code: UiBridgeSecurityErrorCode;
  constructor(code: UiBridgeSecurityErrorCode, message: string) {
    super(message);
    this.name = 'UiBridgeSecurityError';
    this.code = code;
  }
}

export const extractSandboxAttributeValue = (
  raw: string | BridgeSandboxAttributeLike | null | undefined,
): string => (typeof raw === 'string' ? raw : raw && typeof raw === 'object' && typeof raw.value === 'string' ? raw.value : '');

export function assertSafeSandboxAttribute(
  raw: string | BridgeSandboxAttributeLike | null | undefined,
): typeof SANDBOX_IFRAME_ATTRIBUTE {
  const value = extractSandboxAttributeValue(raw).trim();
  const tokens = value.split(/\s+/).map((t) => t.toLowerCase()).filter(Boolean);
  if (tokens.includes('allow-same-origin')) {
    throw new UiBridgeSecurityError('FORBIDDEN_SANDBOX_SAME_ORIGIN', 'G2 violation: iframe sandbox MUST NEVER include "allow-same-origin".');
  }
  if (!tokens.includes(SANDBOX_IFRAME_ATTRIBUTE)) {
    throw new UiBridgeSecurityError('MISSING_ALLOW_SCRIPTS', `G2 violation: sandbox must be "${SANDBOX_IFRAME_ATTRIBUTE}".`);
  }
  for (const token of tokens) {
    if (!ALLOWED_SANDBOX_TOKENS.has(token)) {
      throw new UiBridgeSecurityError('UNSAFE_SANDBOX_TOKEN', `G2 violation: sandbox token "${token}" is not allowed.`);
    }
  }
  return SANDBOX_IFRAME_ATTRIBUTE;
}

function collectSafeSchemes(base: string[], extras: readonly string[] | undefined, dir: string): string[] {
  const out = [...base];
  for (const raw of extras ?? []) {
    const scheme = String(raw).trim().toLowerCase();
    if (!ALLOWED_SAFE_SCHEMES.has(scheme)) {
      throw new UiBridgeSecurityError('UNSAFE_CSP_DIRECTIVE', `G2 CSP violation: "${raw}" forbidden in ${dir}.`);
    }
    if (!out.includes(scheme)) out.push(scheme);
  }
  return out;
}

export function buildStrictCspHeader(options: UiBridgeCspOptions = {}): string {
  const imgSrc = collectSafeSchemes(
    [...(options.allowDataImages ?? true ? ['data:'] : []), ...(options.allowBlobImages ?? true ? ['blob:'] : [])],
    options.extraImgSources,
    'img-src',
  );
  const fontSrc = collectSafeSchemes(options.allowDataFonts ?? true ? ['data:'] : [], options.extraFontSources, 'font-src');
  const csp = [
    "default-src 'none'",
    `script-src ${options.allowInlineScripts ?? true ? "'unsafe-inline'" : "'none'"}`,
    `style-src ${options.allowInlineStyles ?? true ? "'unsafe-inline'" : "'none'"}`,
    `img-src ${imgSrc.length > 0 ? imgSrc.join(' ') : "'none'"}`,
    `font-src ${fontSrc.length > 0 ? fontSrc.join(' ') : "'none'"}`,
    "connect-src 'none'",
    ...(options.allowDataMedia ? ['media-src data:'] : []),
    "frame-ancestors 'none'",
  ].join('; ');
  assertCspHasNoExternalLinks(csp);
  return csp;
}

export function assertCspHasNoExternalLinks(csp: string): void {
  const directives = new Map<string, string[]>();
  for (const segment of csp.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const [rawName, ...rawTokens] = trimmed.split(/\s+/);
    const name = rawName.toLowerCase();
    const allowed = ALLOWED_CSP_TOKENS[name];
    if (!allowed || rawTokens.length === 0) {
      throw new UiBridgeSecurityError('UNSAFE_CSP_DIRECTIVE', `Invalid CSP directive "${name}".`);
    }
    const tokens = rawTokens.map((t) => t.toLowerCase());
    for (const token of tokens) {
      if (!allowed.has(token)) {
        throw new UiBridgeSecurityError('UNSAFE_CSP_DIRECTIVE', `CSP token "${token}" forbidden in "${name}".`);
      }
    }
    directives.set(name, tokens);
  }
  for (const req of ['default-src', 'connect-src', 'frame-ancestors'] as const) {
    const vals = directives.get(req);
    if (!vals || vals.length !== 1 || vals[0] !== "'none'") {
      throw new UiBridgeSecurityError('UNSAFE_CSP_DIRECTIVE', `CSP ${req} must be 'none'.`);
    }
  }
}

export const escapeScriptCloseTag = (s: string): string => s.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
export const escapeStyleCloseTag = (s: string): string => s.replace(/<\/(style)/gi, '<\\/$1');
export const escapeHtmlAttribute = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escapeHtmlText = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const sanitizeCssTokenName = (name: string): string | null => (CSS_TOKEN_NAME_RE.test(name.trim()) ? name.trim() : null);
export const sanitizeCssTokenValue = (value: string): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 256 && !UNSAFE_CSS_VALUE_RE.test(trimmed) ? trimmed : null;
};

export function sanitizeThemeTokens(tokens: UiBridgeThemeTokens): UiBridgeThemeTokens {
  const clean = (v: string): string => sanitizeCssTokenValue(v) ?? '';
  const customTokens: Record<string, string> = {};
  for (const [rk, rv] of Object.entries(tokens.customTokens ?? {})) {
    const k = sanitizeCssTokenName(rk);
    const v = sanitizeCssTokenValue(rv);
    if (k && v) customTokens[k] = v;
  }
  return {
    '--bg': clean(tokens['--bg']), '--surface': clean(tokens['--surface']), '--ink': clean(tokens['--ink']),
    '--ink-muted': clean(tokens['--ink-muted']), '--border': clean(tokens['--border']), '--accent': clean(tokens['--accent']),
    resolvedTheme: tokens.resolvedTheme === 'dark' ? 'dark' : 'light',
    ...(Object.keys(customTokens).length > 0 ? { customTokens } : {}),
  };
}

export function normalizeBundleAssetPath(rawPath: string, baseDir = ''): string {
  const cleaned = rawPath.split('#')[0].split('?')[0].trim();
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new UiBridgeSecurityError('PATH_TRAVERSAL', `Invalid .fdbpkg ui/ path "${rawPath}".`);
  }
  if (EXTERNAL_URL_RE.test(cleaned)) {
    throw new UiBridgeSecurityError('EXTERNAL_ASSET_FORBIDDEN', `External URL "${rawPath}" forbidden.`);
  }
  if (cleaned.startsWith('/')) {
    throw new UiBridgeSecurityError('PATH_TRAVERSAL', `Absolute path "${rawPath}" forbidden.`);
  }
  const resolved: string[] = [];
  for (const part of (baseDir ? `${baseDir}/${cleaned}` : cleaned).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) throw new UiBridgeSecurityError('PATH_TRAVERSAL', `Path traversal in "${rawPath}".`);
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  if (resolved.length === 0) throw new UiBridgeSecurityError('PATH_TRAVERSAL', `Empty path "${rawPath}".`);
  return resolved.join('/');
}

export function sanitizeSvgMarkup(rawSvg: string): { svg: string; warnings: string[] } {
  const warnings: string[] = [];
  let svg = rawSvg;
  const rules: Array<[RegExp, string, (input: string) => string]> = [
    [/<script\b/i, 'Stripped <script> from SVG.', (s) => s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '').replace(/<script\b[^>]*\/\s*>/gi, '')],
    [/<foreignObject\b/i, 'Stripped <foreignObject> from SVG.', (s) => s.replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject\s*>/gi, '').replace(/<foreignObject\b[^>]*\/\s*>/gi, '')],
    [/\s+on[a-z]+\s*=/i, 'Stripped inline event handlers from SVG.', (s) => s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')],
    [/\s+(?:xlink:)?href\s*=\s*["']\s*(?:javascript:|vbscript:|https?:|\/\/)/i, 'Stripped unsafe href from SVG.', (s) => s.replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript:|vbscript:|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|https?:|\/\/)[^']*')/gi, '')],
  ];
  for (const [pattern, warning, transform] of rules) {
    if (pattern.test(svg)) { warnings.push(warning); svg = transform(svg); }
  }
  return { svg: svg.trim(), warnings };
}
