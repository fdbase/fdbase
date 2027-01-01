import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { BookmarkPlus, Check, MessageSquarePlus, SendHorizontal, ShieldAlert, X } from 'lucide-react';
import { Sheet } from '../primitives';
import './ArtifactViewerDrawer.css';

export const MAX_ARTIFACT_HTML_BYTES = 5 * 1024 * 1024;
export const ARTIFACT_FOLLOWUP_MAX_WIDTH_PX = 480;
export const ARTIFACT_LINK_GESTURE_WINDOW_MS = 1000;
export const ARTIFACT_SANDBOX_ATTR = 'allow-scripts allow-forms allow-downloads';
export const ARTIFACT_INSET_COLLAPSED_BOTTOM_PX = 16;
export const ARTIFACT_INSET_EXPANDED_BOTTOM_PX = 84;

export interface ArtifactPageInset {
  readonly top: number;
  readonly bottom: number;
}
export type ArtifactValidationResult =
  | { readonly ok: true; readonly byteLength: number; readonly maxBytes: number }
  | { readonly ok: false; readonly reason: 'empty' | 'size_exceeded'; readonly byteLength: number; readonly maxBytes: number };

export interface ArtifactFollowUpPayload {
  readonly artifactId: string;
  readonly replyTo: string;
  readonly prompt: string;
}
export interface ArtifactSavePayload {
  readonly artifactId: string;
  readonly title: string;
  readonly html: string;
  readonly revision: number;
  readonly byteLength: number;
}
export interface ArtifactViewerDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  artifactId: string;
  title: string;
  html: string;
  revision?: number;
  notify?: boolean;
  onFollowUp?: (payload: ArtifactFollowUpPayload) => void | Promise<void>;
  onSaveToWorkspace?: (payload: ArtifactSavePayload) => void | Promise<void>;
  onOpenExternalUrl?: (url: string) => void;
}
export type ArtifactEscapeAction = 'ignore' | 'collapse_followup' | 'close_drawer';

interface DrawerUiState {
  readonly followUpOpen: boolean;
  readonly followUpSending: boolean;
  readonly savePhase: 'idle' | 'saving' | 'saved' | 'error';
  readonly saveError: string | null;
  readonly notifiedRevision: number | null;
}
const INITIAL_UI_STATE: DrawerUiState = {
  followUpOpen: false,
  followUpSending: false,
  savePhase: 'idle',
  saveError: null,
  notifiedRevision: null,
};
const utf8Encoder = new TextEncoder();

export function validateArtifactHtml(html: string, maxBytes: number = MAX_ARTIFACT_HTML_BYTES): ArtifactValidationResult {
  const byteLength = utf8Encoder.encode(html).byteLength;
  if (byteLength === 0 || html.trim().length === 0) return { ok: false, reason: 'empty', byteLength, maxBytes };
  if (byteLength > maxBytes) return { ok: false, reason: 'size_exceeded', byteLength, maxBytes };
  return { ok: true, byteLength, maxBytes };
}

export function shouldNotifyArtifactReload(params: { notify?: boolean; revision: number; previousRevision?: number }): boolean {
  return params.notify === true && params.previousRevision !== undefined && params.revision > params.previousRevision;
}

export function resolveArtifactEscapeAction(state: {
  drawerOpen: boolean;
  followUpOpen: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}): ArtifactEscapeAction {
  if (!state.drawerOpen || state.defaultPrevented || state.isComposing || state.keyCode === 229) return 'ignore';
  return state.followUpOpen ? 'collapse_followup' : 'close_drawer';
}

export function isAllowedExternalLink(rawUrl: string, gestureAgeMs: number): boolean {
  if (!Number.isFinite(gestureAgeMs) || gestureAgeMs < 0 || gestureAgeMs > ARTIFACT_LINK_GESTURE_WINDOW_MS) return false;
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Token-aware CSS viewport unit rewriter preserving comments, quoted strings, and `url(...)` Data URIs. */
export function rewriteViewportUnitsInCss(cssText: string): string {
  if (!/(?:d|l|s)?vh\b/i.test(cssText)) return cssText;
  let out = '';
  let i = 0;
  const len = cssText.length;
  let calcDepth = 0;
  const fnStack: string[] = [];
  const isIdent = (c: string) => /[A-Za-z0-9_-]/.test(c);
  const isDigit = (c: string) => c >= '0' && c <= '9';
  const scanQuoted = (start: number, q: string) => {
    let j = start + 1;
    while (j < len) {
      if (cssText[j] === '\\') { j += 2; continue; }
      if (cssText[j] === q) return j + 1;
      j += 1;
    }
    return j;
  };

  while (i < len) {
    const ch = cssText[i];
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      const next = end === -1 ? len : end + 2;
      out += cssText.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = scanQuoted(i, ch);
      out += cssText.slice(i, next);
      i = next;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && cssText.slice(i, i + 4).toLowerCase() === 'url(' && (i === 0 || !isIdent(cssText[i - 1]))) {
      let j = i + 4;
      while (j < len && /\s/.test(cssText[j])) j += 1;
      if (cssText[j] === '"' || cssText[j] === "'") j = scanQuoted(j, cssText[j]);
      while (j < len && cssText[j] !== ')') j += cssText[j] === '\\' ? 2 : 1;
      if (j < len) j += 1;
      out += cssText.slice(i, j);
      i = j;
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      let j = i;
      while (j < len && isIdent(cssText[j])) j += 1;
      const ident = cssText.slice(i, j);
      if (cssText[j] === '(') {
        const lower = ident.toLowerCase();
        fnStack.push(lower);
        if (lower === 'calc' || lower === 'min' || lower === 'max' || lower === 'clamp') calcDepth += 1;
        out += `${ident}(`;
        i = j + 1;
        continue;
      }
      out += ident;
      i = j;
      continue;
    }
    if (ch === '(' || ch === ')') {
      if (ch === '(') fnStack.push('');
      else {
        const popped = fnStack.pop();
        if (popped === 'calc' || popped === 'min' || popped === 'max' || popped === 'clamp') calcDepth = Math.max(0, calcDepth - 1);
      }
      out += ch;
      i += 1;
      continue;
    }
    const prev = i > 0 ? cssText[i - 1] : '';
    const numStart = isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(cssText[i + 1])) || ((ch === '+' || ch === '-') && i + 1 < len && (isDigit(cssText[i + 1]) || (cssText[i + 1] === '.' && i + 2 < len && isDigit(cssText[i + 2]))));
    if (numStart && !isIdent(prev)) {
      let j = i + (cssText[i] === '+' || cssText[i] === '-' ? 1 : 0);
      while (j < len && isDigit(cssText[j])) j += 1;
      if (cssText[j] === '.') { j += 1; while (j < len && isDigit(cssText[j])) j += 1; }
      const numPart = cssText.slice(i, j);
      const unit3 = cssText.slice(j, j + 3).toLowerCase();
      const unitLen = unit3 === 'dvh' || unit3 === 'lvh' || unit3 === 'svh' ? 3 : unit3.startsWith('vh') ? 2 : 0;
      if (unitLen > 0 && (j + unitLen >= len || !isIdent(cssText[j + unitLen]))) {
        out += calcDepth > 0 ? `(${numPart} * var(--vh, 1vh))` : `calc(${numPart} * var(--vh, 1vh))`;
        i = j + unitLen;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function buildArtifactPageInsetScript(initialInset: ArtifactPageInset): string {
  const safeTop = Math.max(0, Math.round(initialInset.top));
  const safeBottom = Math.max(0, Math.round(initialInset.bottom));
  return `(function(){
  var inset={top:${safeTop},bottom:${safeBottom}},rewriteViewportUnitsInCss=${rewriteViewportUnitsInCss.toString()},tracked=[],lastGestureAt=0;
  function mark(){lastGestureAt=Date.now();}
  if(typeof window!=='undefined'&&window.addEventListener){window.addEventListener('pointerdown',mark,true);window.addEventListener('click',mark,true);window.addEventListener('keydown',mark,true);}
  function rewriteSheets(root){
    if(!root)return;
    var styles=root.querySelectorAll?root.querySelectorAll('style'):[];
    for(var i=0;i<styles.length;i++){var t=styles[i];if(!t||t.getAttribute('data-fdb-vh-rewritten')==='1')continue;var r=t.textContent||'',n=rewriteViewportUnitsInCss(r);if(n!==r)t.textContent=n;t.setAttribute('data-fdb-vh-rewritten','1');}
    if(root.adoptedStyleSheets){for(var s=0;s<root.adoptedStyleSheets.length;s++){var sh=root.adoptedStyleSheets[s];if(!sh||sh.__fdbVhRewritten)continue;try{var css=sh.cssRules?Array.prototype.map.call(sh.cssRules,function(x){return x.cssText;}).join('\\n'):'',rw=rewriteViewportUnitsInCss(css);if(rw!==css&&typeof sh.replaceSync==='function')sh.replaceSync(rw);sh.__fdbVhRewritten=true;}catch(e){void e;}}}
  }
  function collect(root,out){if(!root||!root.querySelectorAll)return;var list=root.querySelectorAll('*');for(var i=0;i<list.length;i++){var el=list[i];out.push(el);if(el.shadowRoot){rewriteSheets(el.shadowRoot);collect(el.shadowRoot,out);}}}
  function px(v){if(!v||v==='auto')return null;var n=parseFloat(v);return Number.isFinite(n)?n:null;}
  function apply(next){
    if(next)inset={top:Math.max(0,Math.round(Number(next.top)||0)),bottom:Math.max(0,Math.round(Number(next.bottom)||0))};
    if(typeof document==='undefined'||!document.documentElement)return;
    var de=document.documentElement,vh=Math.max(120,(typeof window!=='undefined'?window.innerHeight:600)-inset.top-inset.bottom);
    de.style.setProperty('--vh',(vh/100)+'px');de.style.setProperty('--artifact-inset-top',inset.top+'px');de.style.setProperty('--artifact-inset-bottom',inset.bottom+'px');
    de.style.scrollPaddingTop=inset.top+'px';de.style.scrollPaddingBottom=inset.bottom+'px';
    if(document.body&&document.body.style)document.body.style.paddingBottom=inset.bottom>0?inset.bottom+'px':'';
    rewriteSheets(document);
    for(var r=0;r<tracked.length;r++){var pe=tracked[r];if(!pe||!pe.style||!pe.dataset)continue;var tr=pe.style.transition;pe.style.transition='none';if(pe.dataset.fdbOrigBottom!==undefined){pe.style.bottom=pe.dataset.fdbOrigBottom;delete pe.dataset.fdbOrigBottom;}if(pe.dataset.fdbOrigTop!==undefined){pe.style.top=pe.dataset.fdbOrigTop;delete pe.dataset.fdbOrigTop;}pe.style.transition=tr;}
    tracked=[];
    if(typeof window==='undefined'||typeof window.getComputedStyle!=='function')return;
    var all=[];collect(document,all);
    for(var i=0;i<all.length;i++){
      var el=all[i],cs=window.getComputedStyle(el);if(!cs||(cs.position!=='fixed'&&cs.position!=='sticky'))continue;
      var b=px(cs.bottom),t=px(cs.top),tb=b!==null&&b<=48&&inset.bottom>0,tt=t!==null&&t<=48&&inset.top>0;if(!tb&&!tt)continue;
      var otr=el.style.transition;el.style.transition='none';
      if(tb){el.dataset.fdbOrigBottom=el.style.bottom||'';el.style.bottom=(b+inset.bottom)+'px';}
      if(tt){el.dataset.fdbOrigTop=el.style.top||'';el.style.top=(t+inset.top)+'px';}
      tracked.push(el);el.style.transition=otr;
    }
  }
  if(typeof window!=='undefined'&&window.addEventListener){
    window.addEventListener('resize',function(){apply();});
    window.addEventListener('message',function(ev){if(ev&&ev.data&&ev.data.type==='fdbase:artifact-inset')apply({top:ev.data.top,bottom:ev.data.bottom});});
    window.addEventListener('click',function(ev){var n=ev&&ev.target;while(n&&n.tagName!=='A')n=n.parentElement;if(n&&n.getAttribute){var h=n.getAttribute('href');if(h&&!h.startsWith('#')){ev.preventDefault();if(window.parent&&window.parent.postMessage)window.parent.postMessage({type:'fdbase:artifact-link',href:h,gestureAgeMs:Math.max(0,Date.now()-lastGestureAt)},'*');}}},true);
  }
  if(typeof globalThis!=='undefined')globalThis.__fdbaseApplyArtifactInset=apply;
  if(typeof document!=='undefined'&&document.readyState==='loading'&&document.addEventListener)document.addEventListener('DOMContentLoaded',function(){apply();});else apply();
})();`;
}

export function injectArtifactPageInset(html: string, inset: ArtifactPageInset): string {
  const rewritten = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, o: string, body: string, c: string) => `${o}${rewriteViewportUnitsInCss(body)}${c}`);
  const scriptTag = `<script data-fdbase-artifact-inset="1">${buildArtifactPageInsetScript(inset)}</script>`;
  if (/<\/head>/i.test(rewritten)) return rewritten.replace(/<\/head>/i, `${scriptTag}</head>`);
  if (/<body\b[^>]*>/i.test(rewritten)) return rewritten.replace(/<body\b[^>]*>/i, (m) => `${scriptTag}${m}`);
  return `${scriptTag}${rewritten}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function ArtifactViewerDrawer({
  open,
  onOpenChange,
  artifactId,
  title,
  html,
  revision = 1,
  notify = false,
  onFollowUp,
  onSaveToWorkspace,
  onOpenExternalUrl,
}: ArtifactViewerDrawerProps) {
  const [ui, setUi] = useState<DrawerUiState>(INITIAL_UI_STATE);
  const [draftsByArtifact, setDraftsByArtifact] = useState<Record<string, string>>({});
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const followUpInputRef = useRef<HTMLInputElement | null>(null);
  const prevRevisionRef = useRef<number>(revision);

  const currentDraft = draftsByArtifact[artifactId] ?? '';
  const validation = useMemo(() => validateArtifactHtml(html), [html]);
  const activeInset = useMemo<ArtifactPageInset>(
    () => ({ top: 0, bottom: ui.followUpOpen ? ARTIFACT_INSET_EXPANDED_BOTTOM_PX : ARTIFACT_INSET_COLLAPSED_BOTTOM_PX }),
    [ui.followUpOpen],
  );
  const initialInsetRef = useRef<ArtifactPageInset>(activeInset);
  const sandboxedSrcDoc = useMemo(() => (validation.ok ? injectArtifactPageInset(html, initialInsetRef.current) : ''), [html, validation.ok]);

  useEffect(() => {
    const previousRevision = prevRevisionRef.current;
    prevRevisionRef.current = revision;
    if (shouldNotifyArtifactReload({ notify, revision, previousRevision })) {
      setUi((prev) => ({ ...prev, notifiedRevision: revision }));
    }
  }, [notify, revision]);

  const postInsetToIframe = useCallback((inset: ArtifactPageInset) => {
    iframeRef.current?.contentWindow?.postMessage({ type: 'fdbase:artifact-inset', top: inset.top, bottom: inset.bottom }, '*');
  }, []);

  useEffect(() => {
    if (open && validation.ok) postInsetToIframe(activeInset);
  }, [activeInset, open, postInsetToIframe, validation.ok]);

  useEffect(() => {
    if (!open) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: string; href?: unknown; gestureAgeMs?: unknown } | null;
      if (data?.type === 'fdbase:artifact-link' && typeof data.href === 'string' && typeof data.gestureAgeMs === 'number' && isAllowedExternalLink(data.href, data.gestureAgeMs)) {
        if (onOpenExternalUrl) onOpenExternalUrl(data.href);
        else window.open(data.href, '_blank', 'noopener,noreferrer');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onOpenExternalUrl, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (resolveArtifactEscapeAction({ drawerOpen: open, followUpOpen: ui.followUpOpen, isComposing: event.isComposing, keyCode: event.keyCode, defaultPrevented: event.defaultPrevented }) === 'collapse_followup') {
        event.preventDefault();
        event.stopPropagation();
        setUi((prev) => ({ ...prev, followUpOpen: false }));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, ui.followUpOpen]);

  useEffect(() => { if (ui.followUpOpen) followUpInputRef.current?.focus(); }, [ui.followUpOpen]);
  useEffect(() => { if (!open) setUi(INITIAL_UI_STATE); }, [open]);

  const handleSheetOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen && ui.followUpOpen) {
      setUi((prev) => ({ ...prev, followUpOpen: false }));
      return;
    }
    onOpenChange(nextOpen);
  }, [onOpenChange, ui.followUpOpen]);

  const handleSaveToWorkspace = useCallback(async () => {
    if (!validation.ok || !onSaveToWorkspace || ui.savePhase === 'saving') return;
    setUi((prev) => ({ ...prev, savePhase: 'saving', saveError: null }));
    try {
      await onSaveToWorkspace({ artifactId, title, html, revision, byteLength: validation.byteLength });
      setUi((prev) => ({ ...prev, savePhase: 'saved', saveError: null }));
    } catch (err) {
      setUi((prev) => ({ ...prev, savePhase: 'error', saveError: err instanceof Error && err.message.trim() ? err.message : '沉淀到工作区失败，请稍后重试。' }));
    }
  }, [artifactId, html, onSaveToWorkspace, revision, title, ui.savePhase, validation]);

  const handleSendFollowUp = useCallback(async () => {
    const prompt = currentDraft.trim();
    if (!prompt || ui.followUpSending || !onFollowUp) return;
    setUi((prev) => ({ ...prev, followUpSending: true }));
    try {
      await onFollowUp({ artifactId, replyTo: artifactId, prompt });
      setDraftsByArtifact((prev) => ({ ...prev, [artifactId]: '' }));
      setUi((prev) => ({ ...prev, followUpSending: false, followUpOpen: false }));
    } catch {
      setUi((prev) => ({ ...prev, followUpSending: false }));
    }
  }, [artifactId, currentDraft, onFollowUp, ui.followUpSending]);

  const handleFollowUpKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setUi((prev) => ({ ...prev, followUpOpen: false }));
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.repeat) {
      event.preventDefault();
      void handleSendFollowUp();
    }
  }, [handleSendFollowUp]);

  return (
    <Sheet side="right" open={open} onOpenChange={handleSheetOpenChange} title={title} description="独立沙箱预览" className="artifact-drawer-popup">
      <div className="artifact-drawer-shell">
        <div className="artifact-drawer-toolbar">
          <div className="artifact-drawer-meta">
            <span className="artifact-drawer-meta-text">v{revision} · {formatByteSize(validation.byteLength)}</span>
            {ui.notifiedRevision !== null ? <span className="artifact-drawer-reload-note">已更新至 v{ui.notifiedRevision}</span> : null}
          </div>
          <div className="artifact-drawer-actions">
            {onSaveToWorkspace ? (
              <button type="button" className="artifact-action-btn artifact-action-btn--primary" disabled={!validation.ok || ui.savePhase === 'saving'} onClick={() => void handleSaveToWorkspace()}>
                {ui.savePhase === 'saved' ? <><Check size={14} strokeWidth={1.75} aria-hidden="true" /><span>已沉淀到工作区</span></> : <><BookmarkPlus size={14} strokeWidth={1.75} aria-hidden="true" /><span>{ui.savePhase === 'saving' ? '正在沉淀…' : '沉淀到工作区'}</span></>}
              </button>
            ) : null}
          </div>
        </div>

        {ui.savePhase === 'error' && ui.saveError ? <div className="artifact-status-banner artifact-status-banner--error" role="alert"><span>{ui.saveError}</span></div> : null}

        <div className="artifact-stage">
          {validation.ok ? (
            <iframe ref={iframeRef} key={`${artifactId}:${revision}`} title={title} className="artifact-iframe" sandbox={ARTIFACT_SANDBOX_ATTR} referrerPolicy="no-referrer" srcDoc={sandboxedSrcDoc} onLoad={() => postInsetToIframe(activeInset)} />
          ) : (
            <div className="artifact-blocked-state" role="status">
              <ShieldAlert size={24} strokeWidth={1.75} aria-hidden="true" />
              <h3 className="artifact-blocked-title">{validation.reason === 'size_exceeded' ? '页面体积超过 5 MiB 安全上限' : '暂无可预览的 HTML 内容'}</h3>
              <p className="artifact-blocked-desc">{validation.reason === 'size_exceeded' ? `当前文件为 ${formatByteSize(validation.byteLength)}，超出沙箱预览 5 MiB 限制。请精简内嵌资源后重新生成。` : '当前产物为空，等待生成完成后将自动静默刷新。'}</p>
            </div>
          )}

          {validation.ok && onFollowUp ? (
            <div className="artifact-followup-dock">
              {ui.followUpOpen ? (
                <div className="artifact-followup-bar" role="region" aria-label="局部追问">
                  <input ref={followUpInputRef} type="text" className="artifact-followup-input" value={currentDraft} placeholder="针对此页面局部追问…（按 Esc 收起）" aria-label="局部追问输入框" onChange={(e) => { const v = e.target.value; setDraftsByArtifact((prev) => ({ ...prev, [artifactId]: v })); }} onKeyDown={handleFollowUpKeyDown} />
                  <button type="button" className="artifact-followup-send" aria-label="发送局部追问" disabled={currentDraft.trim().length === 0 || ui.followUpSending} onClick={() => void handleSendFollowUp()}>
                    <SendHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button type="button" className="artifact-followup-collapse" aria-label="收起局部追问" onClick={() => setUi((prev) => ({ ...prev, followUpOpen: false }))}>
                    <X size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
              ) : (
                <button type="button" className="artifact-followup-orb" aria-label="局部追问" title="局部追问" onClick={() => setUi((prev) => ({ ...prev, followUpOpen: true }))}>
                  <MessageSquarePlus size={18} strokeWidth={1.75} aria-hidden="true" />
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}
