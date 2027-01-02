import { assertSafeSandboxAttribute, sanitizeThemeTokens } from './security';
import type {
  BridgeIframeElementLike, BridgeMessageEventLike, BridgeMessageHubLike, UiBridgeActionEvent,
  UiBridgeAllowedMethod, UiBridgeAuditEntry, UiBridgeContext, UiBridgeEvent, UiBridgeHandshakeInfo,
  UiBridgeResizeReport, UiBridgeRpcRequest, UiBridgeRpcResponse, UiBridgeThemeTokens, UiBridgeWriteProposal,
} from './types';

export const UI_BRIDGE_PROTOCOL_VERSION = '2.0' as const;
export const UI_BRIDGE_ERROR_FORBIDDEN = -32003;
export const UI_BRIDGE_ERROR_INVALID_PARAMS = -32602;
export const UI_BRIDGE_ERROR_METHOD_NOT_FOUND = -32601;
export const UI_BRIDGE_ERROR_INTERNAL = -32603;

export const UI_BRIDGE_ALLOWED_METHODS: readonly UiBridgeAllowedMethod[] = [
  'bridge.hello', 'theme.get', 'context.get', 'query.readonly',
  'nav.request', 'action.emit', 'hitl.proposeWrite', 'ui.resize',
] as const;

const ALLOWLIST: ReadonlySet<string> = new Set(UI_BRIDGE_ALLOWED_METHODS);
const FORBIDDEN_PREFIXES: readonly string[] = [
  'vault.', 'storage.', 'dom.', 'cookie.', 'secret.', 'token.', 'shell.', 'fs.', 'eval.',
];

let idSeq = 0;
const nextId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${++idSeq}`;
const isForbiddenMethod = (m: string): boolean => FORBIDDEN_PREFIXES.some((p) => m.startsWith(p));

function isRpcRequest(val: unknown): val is UiBridgeRpcRequest {
  if (typeof val !== 'object' || val === null) return false;
  const c = val as Record<string, unknown>;
  return c.jsonrpc === '2.0' && (typeof c.id === 'string' || typeof c.id === 'number') && typeof c.method === 'string' && c.method.length > 0;
}

export interface CreateUiBridgeHostOptions {
  iframe: BridgeIframeElementLike;
  messageHub: BridgeMessageHubLike;
  context: UiBridgeContext;
  getThemeTokens: () => UiBridgeThemeTokens;
  channelId?: string;
  minHeight?: number;
  maxHeight?: number;
  onHandshake?: (info: UiBridgeHandshakeInfo) => void;
  onReadonlyQuery?: (params: Record<string, unknown>) => Promise<unknown> | unknown;
  onNavRequest?: (params: Record<string, unknown>) => Promise<{ accepted: boolean; target?: string }> | { accepted: boolean; target?: string };
  onActionEmit?: (event: UiBridgeActionEvent) => Promise<unknown> | unknown;
  onProposeWrite: (proposal: UiBridgeWriteProposal) => void;
  onResize?: (report: UiBridgeResizeReport) => void;
  onAuditEvent?: (entry: UiBridgeAuditEntry) => void;
}

export interface UiBridgeHostHandle {
  pushThemeUpdate: (overrideTokens?: UiBridgeThemeTokens) => void;
  pushContextUpdate: (nextContext: UiBridgeContext) => void;
  isHandshakeComplete: () => boolean;
  destroy: () => void;
}

export function createUiBridgeHost(options: CreateUiBridgeHostOptions): UiBridgeHostHandle {
  assertSafeSandboxAttribute(
    typeof options.iframe.getAttribute === 'function' ? options.iframe.getAttribute('sandbox') : options.iframe.sandbox,
  );
  let activeContext: UiBridgeContext = { ...options.context };
  let disposed = false;
  let handshakeComplete = false;
  const minHeight = options.minHeight ?? 120;
  const maxHeight = options.maxHeight ?? 2400;

  const post = (payload: UiBridgeRpcResponse | UiBridgeEvent): void => {
    if (!disposed) options.iframe.contentWindow?.postMessage(payload, '*');
  };
  const audit = (method: string, status: UiBridgeAuditEntry['status'], detail: string, code?: number): void => {
    options.onAuditEvent?.({
      id: nextId('rpc'), method, status, code, detail,
      timestamp: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    });
  };
  const replyErr = (id: string | number, method: string, status: UiBridgeAuditEntry['status'], code: number, detail: string, message: string): void => {
    audit(method, status, detail, code);
    post({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const forwardHitl = (params: Record<string, unknown>, id: string | number, method: string): void => {
    const action = typeof params.action === 'string' && params.action.trim() ? params.action.trim() : 'write.propose';
    const targetUri = typeof params.targetUri === 'string' && params.targetUri.trim() ? params.targetUri.trim() : activeContext.sourceUri;
    const summary = typeof params.summary === 'string' && params.summary.trim() ? params.summary.trim() : '插件提交了一项待审批的写操作提案';
    const proposalId = nextId('hitl');
    options.onProposeWrite({
      proposalId, pluginId: activeContext.pluginId, slot: activeContext.slot, action,
      targetUri, summary, payload: params.payload ?? params, createdAt: new Date().toISOString(),
    });
    audit(method, 'pending_hitl', `已拦截写操作并转入 HITL 审批 (${proposalId})`);
    post({ jsonrpc: '2.0', id, result: { status: 'pending_hitl_approval', proposalId, action } });
  };

  const handleMessage = (event: BridgeMessageEventLike): void => {
    if (disposed || !options.iframe.contentWindow || event.source !== options.iframe.contentWindow) return;
    if (event.origin !== 'null') {
      audit('bridge.origin', 'forbidden', `已拒绝非沙箱来源消息 (origin=${String(event.origin)})`, UI_BRIDGE_ERROR_FORBIDDEN);
      return;
    }
    if (!isRpcRequest(event.data)) return;
    const req = event.data;
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    if (options.channelId && params.__channelId !== undefined && params.__channelId !== options.channelId) {
      replyErr(req.id, req.method, 'forbidden', UI_BRIDGE_ERROR_FORBIDDEN, '已拦截通道标识不匹配的沙箱消息', 'Forbidden: bridge channel mismatch.');
      return;
    }
    if (!ALLOWLIST.has(req.method)) {
      if (isForbiddenMethod(req.method)) {
        replyErr(req.id, req.method, 'forbidden', UI_BRIDGE_ERROR_FORBIDDEN, `已拦截越权调用 ${req.method}`, `Forbidden: method "${req.method}" blocked.`);
      } else {
        replyErr(req.id, req.method, 'not_found', UI_BRIDGE_ERROR_METHOD_NOT_FOUND, `未知方法 ${req.method}`, `Method not found: "${req.method}".`);
      }
      return;
    }

    void (async () => {
      try {
        switch (req.method as UiBridgeAllowedMethod) {
          case 'bridge.hello': {
            const theme = sanitizeThemeTokens(options.getThemeTokens());
            handshakeComplete = true;
            const info: UiBridgeHandshakeInfo = {
              protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, channelId: options.channelId,
              guestVersion: typeof params.guestVersion === 'string' ? params.guestVersion : undefined,
              capabilities: UI_BRIDGE_ALLOWED_METHODS,
            };
            options.onHandshake?.(info);
            audit('bridge.hello', 'ok', `已完成协议握手 (v${UI_BRIDGE_PROTOCOL_VERSION})`);
            post({ jsonrpc: '2.0', id: req.id, result: { ...info, theme, context: { ...activeContext } } });
            return;
          }
          case 'theme.get': {
            const tokens = sanitizeThemeTokens(options.getThemeTokens());
            audit('theme.get', 'ok', `已下发 ${tokens.resolvedTheme === 'dark' ? '深色' : '浅色'} Tone UI 令牌`);
            post({ jsonrpc: '2.0', id: req.id, result: tokens });
            return;
          }
          case 'context.get': {
            const snapshot = { ...activeContext };
            audit('context.get', 'ok', `已返回只读上下文 ${snapshot.sourceUri}`);
            post({ jsonrpc: '2.0', id: req.id, result: snapshot });
            return;
          }
          case 'query.readonly': {
            const result = options.onReadonlyQuery ? await options.onReadonlyQuery(params) : { rows: [], rbacFiltered: true };
            audit('query.readonly', 'ok', '已执行 RBAC 过滤只读查询');
            post({ jsonrpc: '2.0', id: req.id, result });
            return;
          }
          case 'nav.request': {
            const target = typeof params.target === 'string' ? params.target : '';
            const outcome = options.onNavRequest ? await options.onNavRequest(params) : { accepted: Boolean(target), target };
            audit('nav.request', 'ok', target ? `受控导航请求：${target}` : '受控导航请求已处理');
            post({ jsonrpc: '2.0', id: req.id, result: outcome });
            return;
          }
          case 'action.emit': {
            const action = typeof params.action === 'string' ? params.action.trim() : '';
            if (!action) {
              replyErr(req.id, 'action.emit', 'error', UI_BRIDGE_ERROR_INVALID_PARAMS, '缺少必填 action 名称', 'Invalid params: "action" required.');
              return;
            }
            if (params.requiresApproval === true) { forwardHitl(params, req.id, 'action.emit'); return; }
            const ev: UiBridgeActionEvent = {
              actionId: nextId('act'), pluginId: activeContext.pluginId, slot: activeContext.slot,
              action, payload: params.payload ?? null, sourceUri: activeContext.sourceUri, timestamp: new Date().toISOString(),
            };
            const outcome = options.onActionEmit ? await options.onActionEmit(ev) : { accepted: true };
            audit('action.emit', 'ok', `已转发插件动作 ${action}`);
            post({ jsonrpc: '2.0', id: req.id, result: { accepted: true, actionId: ev.actionId, action, outcome } });
            return;
          }
          case 'hitl.proposeWrite': { forwardHitl(params, req.id, 'hitl.proposeWrite'); return; }
          case 'ui.resize': {
            const rawH = params.height;
            if (typeof rawH !== 'number' || !Number.isFinite(rawH) || rawH <= 0) {
              replyErr(req.id, 'ui.resize', 'error', UI_BRIDGE_ERROR_INVALID_PARAMS, '无效画布高度参数', 'Invalid params: positive finite "height" required.');
              return;
            }
            const height = Math.min(maxHeight, Math.max(minHeight, Math.round(rawH)));
            const width = typeof params.width === 'number' && Number.isFinite(params.width) && params.width > 0 ? Math.round(params.width) : undefined;
            options.onResize?.({ height, width });
            audit('ui.resize', 'ok', `画布高度自适应 -> ${height}px`);
            post({ jsonrpc: '2.0', id: req.id, result: { accepted: true, height, width } });
            return;
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Internal bridge error';
        replyErr(req.id, req.method, 'error', UI_BRIDGE_ERROR_INTERNAL, message, message);
      }
    })();
  };

  options.messageHub.addEventListener('message', handleMessage);
  return {
    pushThemeUpdate(overrideTokens?: UiBridgeThemeTokens) {
      post({ jsonrpc: '2.0', method: 'theme.updated', params: sanitizeThemeTokens(overrideTokens ?? options.getThemeTokens()) });
    },
    pushContextUpdate(nextContext: UiBridgeContext) {
      activeContext = { ...nextContext };
      post({ jsonrpc: '2.0', method: 'context.updated', params: activeContext });
    },
    isHandshakeComplete: () => handshakeComplete,
    destroy() { if (!disposed) { disposed = true; options.messageHub.removeEventListener('message', handleMessage); } },
  };
}
