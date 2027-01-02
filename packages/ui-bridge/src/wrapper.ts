import {
  buildStrictCspHeader, escapeHtmlAttribute, escapeHtmlText, escapeScriptCloseTag,
  escapeStyleCloseTag, normalizeBundleAssetPath, SANDBOX_IFRAME_ATTRIBUTE,
  sanitizeSvgMarkup, sanitizeThemeTokens, UiBridgeSecurityError,
} from './security';
import type {
  FdbpkgUiBundle, RenderArtifactOptions, RenderedSandboxArtifact, SandboxArtifactDocument,
  SandboxArtifactFallback, SandboxArtifactVersion, UiBridgeThemeTokens,
  WrapSandboxHtmlOptions, WrappedSandboxDocument,
} from './types';

const META_CSP_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi;
const BASE_TAG_RE = /<base\b[^>]*>/gi;
const EXTERNAL_URL_RE = /^(?:https?:|wss?:|ftp:|file:|\/\/)/i;
const STYLESHEET_LINK_RE = /<link\b([^>]*)>/gi;
const SCRIPT_SRC_TAG_RE = /<script\b([^>]*)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')([^>]*)>\s*<\/script\s*>/gi;

const extractAttr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
};

function buildInitialThemeStyleTag(tokens?: UiBridgeThemeTokens): string {
  if (!tokens) return '';
  const safe = sanitizeThemeTokens(tokens);
  const core = ['--bg', '--surface', '--ink', '--ink-muted', '--border', '--accent'] as const;
  const decls = core.filter((k) => Boolean(safe[k])).map((k) => `${k}: ${safe[k]};`);
  for (const [k, v] of Object.entries(safe.customTokens ?? {})) decls.push(`${k}: ${v};`);
  return decls.length > 0 ? `<style data-fdbase-theme="initial">:root { ${escapeStyleCloseTag(decls.join(' '))} }</style>` : '';
}

export function buildGuestBridgeRuntimeScript(options: {
  channelId?: string; initialTheme?: UiBridgeThemeTokens; autoResize?: boolean;
} = {}): string {
  const themeJson = options.initialTheme ? escapeScriptCloseTag(JSON.stringify(sanitizeThemeTokens(options.initialTheme))) : 'null';
  const channelJson = options.channelId ? escapeScriptCloseTag(JSON.stringify(options.channelId)) : 'null';
  const autoResize = options.autoResize ?? true;
  const code = `(function(){if(window.fdbaseUiBridge)return;var seq=1,pending=Object.create(null),tL=[],cL=[],cid=${channelJson},lastH=0;` +
    `function applyTheme(t){if(!t||typeof t!=='object')return;var r=document.documentElement;if(t.resolvedTheme==='dark'||t.resolvedTheme==='light')r.dataset.theme=t.resolvedTheme;` +
    `['--bg','--surface','--ink','--ink-muted','--border','--accent'].forEach(function(k){if(typeof t[k]==='string'&&t[k])r.style.setProperty(k,t[k]);});` +
    `if(t.customTokens&&typeof t.customTokens==='object'){Object.keys(t.customTokens).forEach(function(k){var v=t.customTokens[k];if(k.indexOf('--')===0&&typeof v==='string'&&v)r.style.setProperty(k,v);});}` +
    `tL.forEach(function(fn){try{fn(t);}catch(_){}});}` +
    `function req(m,p){var id='fdb-'+(seq++),pl=p&&typeof p==='object'?Object.assign({},p):{};if(cid)pl.__channelId=cid;return new Promise(function(res,rej){pending[id]={res:res,rej:rej};window.parent.postMessage({jsonrpc:'2.0',id:id,method:m,params:pl},'*');});}` +
    `function reportHeight(h){var d=document.documentElement,b=document.body,next=typeof h==='number'&&isFinite(h)?Math.ceil(h):Math.ceil(Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0));if(next<=0||next===lastH)return Promise.resolve(null);lastH=next;return req('ui.resize',{height:next,width:d?d.clientWidth:undefined}).catch(function(){return null;});}` +
    `window.addEventListener('message',function(ev){if(ev.source!==window.parent)return;var m=ev.data;if(!m||m.jsonrpc!=='2.0')return;if(m.method==='theme.updated'){applyTheme(m.params);return;}if(m.method==='context.updated'){cL.forEach(function(fn){try{fn(m.params);}catch(_){}});return;}if(m.id&&pending[m.id]){var s=pending[m.id];delete pending[m.id];if(m.error)s.rej(m.error);else s.res(m.result);}});` +
    `var initT=${themeJson};if(initT)applyTheme(initT);` +
    `window.fdbaseUiBridge=Object.freeze({protocolVersion:'2.0',request:req,hello:function(v){return req('bridge.hello',{guestVersion:v||'1.0'}).then(function(r){if(r&&r.theme)applyTheme(r.theme);return r;});},getTheme:function(){return req('theme.get').then(function(r){applyTheme(r);return r;});},getContext:function(){return req('context.get');},queryReadonly:function(p){return req('query.readonly',p||{});},requestNav:function(t,e){return req('nav.request',Object.assign({target:t},e||{}));},emitAction:function(a,p,o){return req('action.emit',Object.assign({action:a,payload:p},o||{}));},proposeWrite:function(p){return req('hitl.proposeWrite',p||{});},reportHeight:reportHeight,onThemeChange:function(fn){if(typeof fn==='function')tL.push(fn);},onContextChange:function(fn){if(typeof fn==='function')cL.push(fn);}});` +
    `window.fdbaseUiBridge.hello('2.0').catch(function(){});if(${autoResize ? 'true' : 'false'}){var run=function(){reportHeight();};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run,{once:true});else run();if(typeof ResizeObserver==='function'&&document.documentElement){try{new ResizeObserver(run).observe(document.documentElement);}catch(_){}}}})();`;
  return `<script data-fdbase-bridge="runtime">${escapeScriptCloseTag(code)}</script>`;
}

function stripForbiddenTags(html: string, warnings: string[]): string {
  let out = html;
  if (META_CSP_RE.test(out)) { warnings.push('Replaced guest CSP with host CSP.'); out = out.replace(META_CSP_RE, ''); }
  if (BASE_TAG_RE.test(out)) { warnings.push('Stripped <base> tag.'); out = out.replace(BASE_TAG_RE, ''); }
  out = out.replace(SCRIPT_SRC_TAG_RE, (full, _p, dq, sq) => {
    const src = (dq ?? sq ?? '').trim();
    if (EXTERNAL_URL_RE.test(src)) { warnings.push(`Blocked external script "${src}".`); return ''; }
    return full;
  });
  return out.replace(STYLESHEET_LINK_RE, (full, attrs) => {
    const href = extractAttr(attrs, 'href')?.trim() ?? '';
    if (href && EXTERNAL_URL_RE.test(href)) { warnings.push(`Blocked external link "${href}".`); return ''; }
    return full;
  });
}

export function wrapSandboxHtmlDocument(rawHtml: string, options: WrapSandboxHtmlOptions = {}): WrappedSandboxDocument {
  const warnings: string[] = [];
  const csp = buildStrictCspHeader(options.csp);
  const headInjection = [
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(csp)}" />`,
    buildInitialThemeStyleTag(options.initialTheme),
    options.injectBridgeRuntime === false
      ? ''
      : buildGuestBridgeRuntimeScript({ channelId: options.channelId, initialTheme: options.initialTheme, autoResize: options.autoResize }),
  ].filter(Boolean).join('\n');

  const cleaned = stripForbiddenTags(rawHtml, warnings);
  let srcDoc: string;
  if (/<head\b[^>]*>/i.test(cleaned)) {
    srcDoc = cleaned.replace(/<head\b[^>]*>/i, (open) => `${open}\n${headInjection}`);
  } else if (/<html\b[^>]*>/i.test(cleaned)) {
    srcDoc = cleaned.replace(/<html\b[^>]*>/i, (open) => `${open}\n<head>\n<meta charset="utf-8" />\n${headInjection}\n</head>`);
  } else {
    srcDoc = `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n${headInjection}\n<title>${escapeHtmlText(options.title ?? 'FDBase G2 Sandbox')}</title>\n</head>\n<body>\n${cleaned}\n</body>\n</html>`;
  }
  return { srcDoc, csp, sandbox: SANDBOX_IFRAME_ATTRIBUTE, warnings };
}

export function assembleFdbpkgBundleHtml(bundle: FdbpkgUiBundle, options: WrapSandboxHtmlOptions = {}): WrappedSandboxDocument {
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(bundle.files)) files.set(normalizeBundleAssetPath(k), v);
  const entryPath = normalizeBundleAssetPath(bundle.entry ?? 'index.html');
  const entryHtml = files.get(entryPath);
  if (typeof entryHtml !== 'string') {
    throw new UiBridgeSecurityError('MISSING_BUNDLE_ENTRY', `Bundle entry "${entryPath}" not found for "${bundle.pluginId}".`);
  }
  const entryDir = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/')) : '';
  const warnings: string[] = [];

  let inlined = entryHtml.replace(STYLESHEET_LINK_RE, (full, attrs) => {
    const rel = extractAttr(attrs, 'rel')?.toLowerCase() ?? '';
    const href = extractAttr(attrs, 'href')?.trim() ?? '';
    if (!href) return full;
    if (EXTERNAL_URL_RE.test(href)) { warnings.push(`Blocked external stylesheet "${href}".`); return ''; }
    if (!rel.split(/\s+/).includes('stylesheet')) return full;
    const target = normalizeBundleAssetPath(href, entryDir);
    const css = files.get(target);
    if (typeof css !== 'string') { warnings.push(`Missing bundle stylesheet "${target}".`); return ''; }
    return `<style data-fdbpkg-asset="${escapeHtmlAttribute(target)}">\n${escapeStyleCloseTag(css)}\n</style>`;
  });

  inlined = inlined.replace(SCRIPT_SRC_TAG_RE, (_full, _p, dq, sq) => {
    const src = (dq ?? sq ?? '').trim();
    if (!src) return '';
    if (EXTERNAL_URL_RE.test(src)) { warnings.push(`Blocked external script "${src}".`); return ''; }
    const target = normalizeBundleAssetPath(src, entryDir);
    const js = files.get(target);
    if (typeof js !== 'string') { warnings.push(`Missing bundle script "${target}".`); return ''; }
    return `<script data-fdbpkg-asset="${escapeHtmlAttribute(target)}">\n${escapeScriptCloseTag(js)}\n</script>`;
  });

  const wrapped = wrapSandboxHtmlDocument(inlined, { ...options, title: options.title ?? bundle.title ?? bundle.pluginId });
  return { ...wrapped, warnings: [...warnings, ...wrapped.warnings] };
}

export function selectArtifactVersion(artifact: SandboxArtifactDocument, requestedVersion?: number): SandboxArtifactVersion {
  if (!artifact.versions || artifact.versions.length === 0) {
    throw new UiBridgeSecurityError('EMPTY_ARTIFACT_VERSIONS', `Artifact "${artifact.artifactId}" has no versions.`);
  }
  const target = requestedVersion ?? artifact.activeVersion;
  if (typeof target === 'number') {
    const found = artifact.versions.find((v) => v.version === target);
    if (found) return found;
  }
  return artifact.versions.reduce((best, cur) => (cur.version > best.version ? cur : best));
}

export function buildArtifactFallback(artifact: SandboxArtifactDocument, requestedVersion?: number): SandboxArtifactFallback {
  const selected = selectArtifactVersion(artifact, requestedVersion);
  const versionLabel = selected.label?.trim() || `v${selected.version}`;
  const summary = selected.summary?.trim() || artifact.defaultSummary?.trim() || `${artifact.title}（${selected.kind.toUpperCase()} · ${versionLabel}）`;
  const markdown =
    selected.fallbackMarkdown?.trim() ||
    artifact.defaultFallbackMarkdown?.trim() ||
    [`### ${artifact.title} (${versionLabel})`, '', summary, selected.changeNote ? `\n- 变更说明：${selected.changeNote}` : '', `- 载体类型：${selected.kind.toUpperCase()} G2 隔离画布（当前端采用零 WebView Markdown 降级视图）`].filter(Boolean).join('\n');
  return {
    artifactId: artifact.artifactId, pluginId: artifact.pluginId, title: artifact.title,
    kind: selected.kind, version: selected.version, versionLabel, totalVersions: artifact.versions.length,
    summary, markdown, createdAt: selected.createdAt, previewPolicy: 'zero-webview-markdown-fallback',
  };
}

export function renderArtifactToSandboxHtml(artifact: SandboxArtifactDocument, options: RenderArtifactOptions = {}): RenderedSandboxArtifact {
  const selected = selectArtifactVersion(artifact, options.version);
  const fallback = buildArtifactFallback(artifact, selected.version);
  if (selected.kind === 'svg') {
    const { svg, warnings: svgWarnings } = sanitizeSvgMarkup(selected.content);
    const svgShell = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtmlText(artifact.title)}</title><style>:root{--bg:Canvas;--surface:Canvas;--ink:CanvasText;--ink-muted:GrayText;--border:currentColor;--accent:CanvasText;}*{box-sizing:border-box;}body{margin:0;padding:14px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;}.fdb-svg-stage{display:flex;justify-content:center;align-items:center;width:100%;overflow:auto;}.fdb-svg-stage svg{max-width:100%;height:auto;display:block;}</style></head><body><main class="fdb-svg-stage" role="img" aria-label="${escapeHtmlAttribute(artifact.title)}">${svg}</main></body></html>`;
    const wrapped = wrapSandboxHtmlDocument(svgShell, { ...options, title: options.title ?? artifact.title });
    return { ...wrapped, warnings: [...svgWarnings, ...wrapped.warnings], version: selected, fallback };
  }
  const wrapped = wrapSandboxHtmlDocument(selected.content, { ...options, title: options.title ?? artifact.title });
  return { ...wrapped, version: selected, fallback };
}
